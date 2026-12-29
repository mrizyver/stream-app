#include <pipewire/pipewire.h>
#include <spa/param/audio/format-utils.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_SOURCES 128
#define MAX_FRAMES 8192
struct client {
    uint32_t id;
    int pid;
    struct pw_client *proxy;
    struct spa_hook hook;
};
static struct client clients[MAX_SOURCES];
struct source {
    uint32_t node, client_id;
    char serial[32], label[256];
    int pid;
    struct pw_node *proxy;
    struct spa_hook hook;
    struct pw_stream *stream;
    struct spa_hook stream_hook;
    float samples[MAX_FRAMES * 2];
    size_t count;
};
static struct source sources[MAX_SOURCES];
static struct pw_main_loop *loop;
static struct pw_core *core;
static struct pw_registry *registry;
static int root_pid, status, sequence;
static bool listing, system_audio, ready;
static const char *selected;

static const char *property(const struct spa_dict *props, const char *key) {
    const char *value = props ? spa_dict_lookup(props, key) : NULL;
    return value ? value : "";
}

static int parent_pid(int pid) {
    char path[64], line[1024];
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    FILE *file = fopen(path, "r");
    if (!file) return -1;
    bool ok = fgets(line, sizeof(line), file) != NULL;
    fclose(file);
    char *end = ok ? strrchr(line, ')') : NULL;
    int parent;
    if (!end || sscanf(end + 1, " %*c %d", &parent) != 1) return -1;
    return parent;
}

static bool allowed(int pid) {
    for (int i = 0; i < 128 && pid > 0; i++) {
        if (pid == root_pid || pid == getpid()) return false;
        if (pid == 1) return true;
        pid = parent_pid(pid);
    }
    return false;
}

// PipeWire normally publishes the process ID on the client, not the playback node.
// Prefer the protocol's peer identity over a client-controlled application label.
static int source_pid(const struct source *source) {
    for (int i = 0; i < MAX_SOURCES; i++) {
        const struct client *client = &clients[i];
        if (!client->proxy || client->id != source->client_id) continue;
        if (source->pid && source->pid != client->pid) return -1;
        return client->pid;
    }
    return -1;
}

static void quit(void *data, int signal_number) {
    (void)data;
    (void)signal_number;
    pw_main_loop_quit(loop);
}

static void fail(const char *error) {
    fprintf(stderr, "%s\n", error);
    status = 1;
    pw_main_loop_quit(loop);
}

static void stop_source(struct source *source) {
    if (source->stream) {
        spa_hook_remove(&source->stream_hook);
        pw_stream_destroy(source->stream);
        source->stream = NULL;
    }
    source->count = 0;
}

static void process(void *data) {
    struct source *source = data;
    struct pw_buffer *buffer = pw_stream_dequeue_buffer(source->stream);
    if (!buffer) return;
    struct spa_buffer *audio = buffer->buffer;
    if (audio->n_datas) {
        struct spa_data *plane = audio->datas;
        if (plane->data && plane->chunk && plane->chunk->offset <= plane->maxsize) {
            size_t bytes = SPA_MIN(plane->chunk->size, plane->maxsize - plane->chunk->offset);
            size_t count = SPA_MIN(bytes / sizeof(float), MAX_FRAMES * 2 - source->count);
            count -= count % 2;
            memcpy(source->samples + source->count, (char *)plane->data + plane->chunk->offset, count * sizeof(float));
            source->count += count;
        }
    }
    pw_stream_queue_buffer(source->stream, buffer);
}

static void stream_state(void *data, enum pw_stream_state old, enum pw_stream_state state, const char *error) {
    (void)data;
    (void)old;
    if (state == PW_STREAM_STATE_ERROR) fail(error ? error : "PipeWire stream failed");
}

static const struct pw_stream_events stream_events = {
    .version = PW_VERSION_STREAM_EVENTS, .process = process, .state_changed = stream_state
};

static void start_source(struct source *source) {
    if (source->stream || !allowed(source_pid(source))) return;
    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Audio", PW_KEY_MEDIA_CATEGORY, "Capture",
        PW_KEY_MEDIA_ROLE, "Music", PW_KEY_TARGET_OBJECT, source->serial,
        PW_KEY_NODE_DONT_RECONNECT, "true", "node.dont-fallback", "true",
        "node.dont-move", "true", PW_KEY_NODE_PASSIVE, "true",
        PW_KEY_NODE_NAME, "desktop-call-capture", NULL);
    source->stream = pw_stream_new(core, "Desktop call capture", props);
    if (!source->stream) return fail("Cannot create capture stream");
    pw_stream_add_listener(source->stream, &source->stream_hook, &stream_events, source);
    uint8_t bytes[1024];
    struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(bytes, sizeof(bytes));
    const struct spa_pod *format = spa_format_audio_raw_build(&builder, SPA_PARAM_EnumFormat,
        &SPA_AUDIO_INFO_RAW_INIT(.format = SPA_AUDIO_FORMAT_F32_LE, .channels = 2,
            .rate = 48000, .position = {SPA_AUDIO_CHANNEL_FL, SPA_AUDIO_CHANNEL_FR}));
    if (pw_stream_connect(source->stream, PW_DIRECTION_INPUT, PW_ID_ANY,
        PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, &format, 1) < 0)
        fail("Cannot connect to selected playback stream");
}

static void node_info(void *data, const struct pw_node_info *info) {
    struct source *source = data;
    if (!info->props) return;
    const char *pid = property(info->props, PW_KEY_APP_PROCESS_ID);
    const char *label = property(info->props, PW_KEY_APP_NAME);
    if (!*label) label = property(info->props, PW_KEY_NODE_NAME);
    if (*label) snprintf(source->label, sizeof(source->label), "%s", label);
    if (*pid) source->pid = atoi(pid);
    if (ready && !listing && (system_audio || !strcmp(source->serial, selected))) start_source(source);
}

static const struct pw_node_events node_events = {.version = PW_VERSION_NODE_EVENTS, .info = node_info};

static void client_info(void *data, const struct pw_client_info *info) {
    struct client *client = data;
    client->pid = atoi(property(info->props, PW_KEY_SEC_PID));
    if (!ready || listing) return;
    for (int i = 0; i < MAX_SOURCES; i++) {
        struct source *source = &sources[i];
        if (!source->proxy || source->client_id != client->id) continue;
        if (system_audio || !strcmp(source->serial, selected)) start_source(source);
    }
}

static const struct pw_client_events client_events = {.version = PW_VERSION_CLIENT_EVENTS, .info = client_info};

static void global(void *data, uint32_t id, uint32_t permissions, const char *type, uint32_t version, const struct spa_dict *props) {
    (void)data;
    (void)permissions;
    (void)version;
    if (!strcmp(type, PW_TYPE_INTERFACE_Client)) {
        for (int i = 0; i < MAX_SOURCES; i++) {
            struct client *client = &clients[i];
            if (client->proxy) continue;
            client->id = id;
            client->pid = 0;
            client->proxy = pw_registry_bind(registry, id, type, PW_VERSION_CLIENT, 0);
            if (client->proxy) pw_client_add_listener(client->proxy, &client->hook, &client_events, client);
            return;
        }
        return fail("Too many PipeWire clients");
    }
    if (strcmp(type, PW_TYPE_INTERFACE_Node) || strcmp(property(props, PW_KEY_MEDIA_CLASS), "Stream/Output/Audio")) return;
    const char *serial = property(props, PW_KEY_OBJECT_SERIAL);
    if (!*serial) return;
    for (int i = 0; i < MAX_SOURCES; i++) {
        struct source *source = &sources[i];
        if (source->proxy) continue;
        source->node = id;
        source->client_id = atoi(property(props, PW_KEY_CLIENT_ID));
        source->pid = atoi(property(props, PW_KEY_APP_PROCESS_ID));
        snprintf(source->serial, sizeof(source->serial), "%s", serial);
        snprintf(source->label, sizeof(source->label), "%s", property(props, PW_KEY_NODE_NAME));
        source->proxy = pw_registry_bind(registry, id, type, PW_VERSION_NODE, 0);
        if (source->proxy) pw_node_add_listener(source->proxy, &source->hook, &node_events, source);
        return;
    }
    fail("Too many playback streams");
}

static void removed(void *data, uint32_t id) {
    (void)data;
    for (int i = 0; i < MAX_SOURCES; i++) {
        struct client *client = &clients[i];
        if (client->proxy && client->id == id) {
            for (int j = 0; j < MAX_SOURCES; j++) {
                if (sources[j].proxy && sources[j].client_id == id) {
                    stop_source(&sources[j]);
                    sources[j].client_id = 0;
                }
            }
            spa_hook_remove(&client->hook);
            pw_proxy_destroy((struct pw_proxy *)client->proxy);
            client->proxy = NULL;
        }
        struct source *source = &sources[i];
        if (!source->proxy || source->node != id) continue;
        if (!listing && !system_audio && !strcmp(source->serial, selected)) quit(NULL, 0);
        stop_source(source);
        spa_hook_remove(&source->hook);
        pw_proxy_destroy((struct pw_proxy *)source->proxy);
        source->proxy = NULL;
    }
}

static const struct pw_registry_events registry_events = {
    .version = PW_VERSION_REGISTRY_EVENTS, .global = global, .global_remove = removed
};

static void print_label(const char *s) {
    putchar('"');
    for (; *s; s++) {
        if (*s == '"' || *s == '\\') putchar('\\');
        if ((unsigned char)*s >= 32) putchar(*s);
    }
    putchar('"');
}

static void done(void *data, uint32_t id, int seq) {
    (void)data;
    if (id != PW_ID_CORE || seq != sequence) return;
    if (!ready) {
        ready = true;
        sequence = pw_core_sync(core, PW_ID_CORE, seq);
        return;
    }
    bool found = false;
    if (listing) putchar('[');
    for (int i = 0; i < MAX_SOURCES; i++) {
        struct source *source = &sources[i];
        if (!source->proxy || !allowed(source_pid(source))) continue;
        if (listing) {
            if (found) putchar(',');
            printf("{\"id\":\"%s\",\"label\":", source->serial);
            print_label(source->label);
            putchar('}');
            found = true;
        } else if (system_audio || !strcmp(source->serial, selected)) {
            start_source(source);
            found = true;
        }
    }
    if (listing) {
        puts("]");
        quit(NULL, 0);
    } else if (!system_audio && !found) fail("Selected playback stream unavailable");
}

static void on_error(void *data, uint32_t id, int seq, int res, const char *message) {
    (void)data;
    (void)seq;
    (void)res;
    if (id == PW_ID_CORE) fail(message);
}
static const struct pw_core_events core_events = {.version = PW_VERSION_CORE_EVENTS, .done = done, .error = on_error};

static void mix(void *data, uint64_t expirations) {
    (void)data;
    (void)expirations;
    float out[MAX_FRAMES * 2] = {0};
    size_t count = 0;
    bool streaming = false;
    for (int i = 0; i < MAX_SOURCES; i++) {
        struct source *source = &sources[i];
        if (!source->stream) continue;
        if (!allowed(source_pid(source))) {
            if (!system_audio) return quit(NULL, 0);
            stop_source(source);
            continue;
        }
        if (pw_stream_get_state(source->stream, NULL) == PW_STREAM_STATE_STREAMING)
            streaming = true;
        count = SPA_MAX(count, source->count);
        for (size_t j = 0; j < source->count; j++) out[j] += source->samples[j];
        source->count = 0;
    }
    // A running graph can deliver more than 10 ms in each buffer. Inserting
    // silence between those buffers breaks the waveform and stretches time.
    // Keep the tap alive only while no playback stream is running.
    if (system_audio && !streaming && !count) count = 480 * 2;
    for (size_t i = 0; i < count; i++) out[i] = SPA_CLAMP(out[i], -1.0f, 1.0f);
    if (count && write(STDOUT_FILENO, out, count * sizeof(float)) != (ssize_t)(count * sizeof(float)))
        fail("Audio output disconnected or blocked");
}

int playback(bool toggle);

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "playback-access")) return playback(false);
    if (argc == 2 && !strcmp(argv[1], "play-pause")) return playback(true);
    listing = argc == 2 && !strcmp(argv[1], "list");
    if (!listing && (argc != 4 || strcmp(argv[1], "capture") || (root_pid = atoi(argv[3])) < 2)) {
        fprintf(stderr, "Usage: audio-capture list | playback-access | play-pause | capture <id|system> <callRootPid>\n");
        return 2;
    }
    if (!listing) {
        selected = argv[2];
        system_audio = !strcmp(selected, "system");
        if (parent_pid(root_pid) < 0) return 2;
        signal(SIGPIPE, SIG_IGN);
        if (fcntl(STDOUT_FILENO, F_SETFL, O_NONBLOCK) < 0) return 1;
    }
    pw_init(NULL, NULL);
    loop = pw_main_loop_new(NULL);
    if (!loop) return 1;
    struct pw_loop *events = pw_main_loop_get_loop(loop);
    struct pw_context *context = pw_context_new(events, NULL, 0);
    if (!context || !(core = pw_context_connect(context, NULL, 0))) {
        fprintf(stderr, "Cannot connect to PipeWire\n");
        return 1;
    }
    struct spa_hook core_hook, registry_hook;
    pw_core_add_listener(core, &core_hook, &core_events, NULL);
    registry = pw_core_get_registry(core, PW_VERSION_REGISTRY, 0);
    if (!registry) return 1;
    pw_registry_add_listener(registry, &registry_hook, &registry_events, NULL);
    pw_loop_add_signal(events, SIGTERM, quit, NULL);
    pw_loop_add_signal(events, SIGINT, quit, NULL);
    if (!listing) {
        struct spa_source *timer = pw_loop_add_timer(events, mix, NULL);
        struct timespec interval = {.tv_nsec = 10000000};
        if (!timer || pw_loop_update_timer(events, timer, &interval, &interval, false) < 0) return 1;
    }
    sequence = pw_core_sync(core, PW_ID_CORE, 0);
    pw_main_loop_run(loop);
    for (int i = 0; i < MAX_SOURCES; i++) if (sources[i].proxy) removed(NULL, sources[i].node);
    for (int i = 0; i < MAX_SOURCES; i++) if (clients[i].proxy) removed(NULL, clients[i].id);
    spa_hook_remove(&registry_hook);
    pw_proxy_destroy((struct pw_proxy *)registry);
    spa_hook_remove(&core_hook);
    pw_core_disconnect(core);
    pw_context_destroy(context);
    pw_main_loop_destroy(loop);
    pw_deinit();
    return status;
}

#include <gio/gio.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#define PLAYER_PATH "/org/mpris/MediaPlayer2"
#define PLAYER_INTERFACE "org.mpris.MediaPlayer2.Player"

static GVariant *bus_call(GDBusConnection *bus, const char *member, GVariant *args,
                          const GVariantType *reply_type) {
    return g_dbus_connection_call_sync(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus", member, args, reply_type, G_DBUS_CALL_FLAGS_NO_AUTO_START, 300, NULL, NULL);
}

static int priority(GDBusConnection *bus, const char *owner) {
    g_autoptr(GVariant) reply = g_dbus_connection_call_sync(bus, owner, PLAYER_PATH,
        "org.freedesktop.DBus.Properties", "GetAll", g_variant_new("(s)", PLAYER_INTERFACE),
        G_VARIANT_TYPE("(a{sv})"), G_DBUS_CALL_FLAGS_NO_AUTO_START, 300, NULL, NULL);
    if (!reply) return 0;
    g_autoptr(GVariant) properties = g_variant_get_child_value(reply, 0);
    gboolean can_control = false, can_play = false, can_pause = false;
    const char *status;
    if (!g_variant_lookup(properties, "CanControl", "b", &can_control) || !can_control ||
        !g_variant_lookup(properties, "PlaybackStatus", "&s", &status)) return 0;
    if (!strcmp(status, "Playing") && g_variant_lookup(properties, "CanPause", "b", &can_pause) && can_pause)
        return 2;
    if (!strcmp(status, "Paused") && g_variant_lookup(properties, "CanPlay", "b", &can_play) && can_play)
        return 1;
    return 0;
}

static char *select_player(GDBusConnection *bus) {
    g_autoptr(GVariant) reply = bus_call(bus, "ListNames", NULL, G_VARIANT_TYPE("(as)"));
    if (!reply) return NULL;
    g_auto(GStrv) names = NULL;
    g_variant_get(reply, "(^as)", &names);
    const char *best_name = NULL;
    char *best_owner = NULL;
    int best_priority = 0;
    for (char **name = names; *name; name++) {
        if (!g_str_has_prefix(*name, "org.mpris.MediaPlayer2.")) continue;
        // Pin the unique connection so replacement of a well-known name cannot
        // redirect the command between discovery and delivery.
        g_autoptr(GVariant) owner_reply = bus_call(bus, "GetNameOwner", g_variant_new("(s)", *name),
            G_VARIANT_TYPE("(s)"));
        if (!owner_reply) continue;
        const char *owner;
        g_variant_get(owner_reply, "(&s)", &owner);
        int rank = priority(bus, owner);
        if (rank > best_priority || (rank && rank == best_priority && strcmp(*name, best_name) < 0)) {
            best_priority = rank;
            best_name = *name;
            g_free(best_owner);
            best_owner = g_strdup(owner);
        }
    }
    return best_owner;
}

int playback(bool toggle) {
    g_autoptr(GDBusConnection) bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    g_autofree char *owner = bus ? select_player(bus) : NULL;
    if (!owner) {
        fprintf(stderr, "No active player\n");
        return 1;
    }
    if (toggle) {
        g_autoptr(GVariant) reply = g_dbus_connection_call_sync(bus, owner, PLAYER_PATH, PLAYER_INTERFACE,
            "PlayPause", NULL, G_VARIANT_TYPE("()"), G_DBUS_CALL_FLAGS_NO_AUTO_START, 1000, NULL, NULL);
        if (!reply) {
            fprintf(stderr, "Play/Pause failed\n");
            return 1;
        }
    }
    puts(toggle ? "toggle" : "ready");
    return 0;
}

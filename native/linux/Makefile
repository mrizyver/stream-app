CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra
PKG_CONFIG ?= pkg-config
PACKAGES = libpipewire-0.3 gio-2.0
audio-capture: capture.c playback.c
	$(CC) -std=gnu11 $(CFLAGS) $(shell $(PKG_CONFIG) --cflags $(PACKAGES)) $^ -o $@ $(shell $(PKG_CONFIG) --libs $(PACKAGES))
clean:
	rm -f audio-capture
.PHONY: clean

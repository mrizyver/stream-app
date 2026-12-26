CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra
PKG_CONFIG ?= pkg-config
audio-capture: capture.c
	$(CC) -std=gnu11 $(CFLAGS) $(shell $(PKG_CONFIG) --cflags libpipewire-0.3) $< -o $@ $(shell $(PKG_CONFIG) --libs libpipewire-0.3)
clean:
	rm -f audio-capture
.PHONY: clean

CC      := clang
OBJCOPY := llvm-objcopy
OBJDUMP := llvm-objdump
CFLAGS  := --target=riscv32 -march=rv32imc -mabi=ilp32 -nostdlib -ffreestanding -O2
LDFLAGS := -fuse-ld=lld -Wl,-Ttext=0x0090b000 -Wl,--entry=_start -Wl,--build-id=none

all: stream_hook.bin ../src/a9000_hook_bin.h

stream_hook.elf: stream_hook.S
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $<

stream_hook.bin: stream_hook.elf
	$(OBJCOPY) -O binary $< $@
	ls -l $@

../src/a9000_hook_bin.h: stream_hook.bin
	python3 -c 'import sys; d=open("stream_hook.bin","rb").read(); d+=b"\x00"*((4-len(d)%4)%4); print("/* Auto-generated from firmware/stream_hook.S — do not edit manually. */\n#pragma once\n#include <stdint.h>\nstatic const uint8_t a9000_hook_bin[] = {\n" + "\n".join("    " + ", ".join(f"0x{b:02x}" for b in d[i:i+12]) + "," for i in range(0, len(d), 12)) + "\n};\nstatic const uint32_t a9000_hook_bin_len = " + str(len(d)) + "u;")' > $@

disasm: stream_hook.elf
	$(OBJDUMP) -d --arch-name=riscv32 --mattr=+c $<

clean:
	rm -f stream_hook.elf stream_hook.bin

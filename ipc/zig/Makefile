# SPDX-License-Identifier: Apache-2.0
ZIG ?= zig
CXX ?= g++
BUILD ?= zig-out
OPT ?= ReleaseFast
CPU ?= baseline
ZIGFLAGS = -lc -fllvm -flto -O $(OPT) -mcpu=$(CPU) --cache-dir $(BUILD)/cache --global-cache-dir $(BUILD)/global-cache
CORE = ../mapping.cpp ../buffer.cpp ../sender.cpp ../receiver.cpp
.PHONY: all check test interop clean
all: $(BUILD)/benchmark32 $(BUILD)/benchmark64
$(BUILD):
	mkdir -p $@
$(BUILD)/checksum.o: ../benchmarks/checksum.cpp ../benchmarks/checksum.hpp | $(BUILD)
	$(CXX) -O3 -std=c++20 -c $< -o $@
# Phony dependency ensures changed CPU/OPT flags rebuild the binaries.
.PHONY: FORCE
$(BUILD)/benchmark%: benchmark%.zig benchmark.zig ipc.zig interop.zig $(BUILD)/checksum.o FORCE
	$(ZIG) build-exe $< $(BUILD)/checksum.o $(ZIGFLAGS) -femit-bin=$@
test:
	$(ZIG) test ipc.zig -lc --cache-dir $(BUILD)/cache --global-cache-dir $(BUILD)/global-cache
	$(ZIG) test ipc.zig -lc -O ReleaseSafe --cache-dir $(BUILD)/cache --global-cache-dir $(BUILD)/global-cache
	$(ZIG) test ipc.zig -lc -O ReleaseFast --cache-dir $(BUILD)/cache --global-cache-dir $(BUILD)/global-cache
$(BUILD)/cpp-peer%: cpp_peer.cpp $(CORE) | $(BUILD)
	$(CXX) -O3 -std=c++20 -DKNITTING_IPC_QUEUE_SLOTS=$* -I.. $^ -o $@
interop: all $(BUILD)/cpp-peer32 $(BUILD)/cpp-peer64
	./$(BUILD)/benchmark32 --interop ./$(BUILD)/cpp-peer32
	./$(BUILD)/benchmark64 --interop ./$(BUILD)/cpp-peer64
check: test interop
clean:
	rm -rf $(BUILD)

// SPDX-License-Identifier: Apache-2.0
// Same workload as benchmarks/benchmark.cpp, with the same checksum object.
const std = @import("std");
const ipc = @import("ipc.zig");
extern "c" fn full_checksum([*]const u8, usize) u64;
extern "c" fn fork() c_int;
extern "c" fn getpid() c_int;
extern "c" fn getppid() c_int;
extern "c" fn prctl(c_int, ...) c_int;
extern "c" fn waitpid(c_int, *c_int, c_int) c_int;
extern "c" fn alarm(c_uint) c_uint;
extern "c" fn _exit(c_int) noreturn;
extern "c" fn close(c_int) c_int;
extern "c" fn socketpair(c_int, c_int, c_int, *[2]c_int) c_int;
extern "c" fn send(c_int, [*]const u8, usize, c_int) isize;
extern "c" fn recv(c_int, [*]u8, usize, c_int) isize;
extern "c" fn __errno_location() *c_int;
extern "c" fn sched_setaffinity(c_int, usize, *const [16]u64) c_int;
extern "c" fn sched_getcpu() c_int;
const Timespec = extern struct { seconds: i64, nanos: i64 };
extern "c" fn clock_gettime(c_int, *Timespec) c_int;
extern "c" fn malloc(usize) ?*anyopaque;
extern "c" fn free(?*anyopaque) void;
extern "c" fn printf([*:0]const u8, ...) c_int;
extern "c" fn qsort(*anyopaque, usize, usize, *const fn (*const anyopaque, *const anyopaque) callconv(.c) c_int) void;
fn check(ok: bool, comptime message: []const u8) void {
    if (!ok) @panic(message);
}
fn pin(cpu: usize) void {
    check(cpu < 1024, "invalid CPU");
    var mask: [16]u64 = @splat(0);
    mask[cpu / 64] |= @as(u64, 1) << @as(u6, @intCast(cpu % 64));
    check(sched_setaffinity(0, @sizeOf(@TypeOf(mask)), &mask) == 0 and sched_getcpu() == cpu, "CPU affinity");
}
fn seconds(clock: c_int) f64 {
    var t: Timespec = undefined;
    check(clock_gettime(clock, &t) == 0, "clock_gettime");
    return @as(f64, @floatFromInt(t.seconds)) + @as(f64, @floatFromInt(t.nanos)) * 1e-9;
}
fn nanos() u64 {
    var t: Timespec = undefined;
    check(clock_gettime(1, &t) == 0, "clock_gettime");
    return @as(u64, @intCast(t.seconds)) * 1000000000 + @as(u64, @intCast(t.nanos));
}
fn sendAll(fd: c_int, bytes: []const u8) void {
    var at: usize = 0;
    while (at < bytes.len) {
        const n = send(fd, bytes.ptr + at, bytes.len - at, 0x4000);
        if (n < 0 and __errno_location().* == 4) continue;
        check(n > 0, "send failed");
        at += @intCast(n);
    }
}
fn receiveAll(fd: c_int, bytes: []u8) void {
    var at: usize = 0;
    while (at < bytes.len) {
        const n = recv(fd, bytes.ptr + at, bytes.len - at, 0);
        if (n < 0 and __errno_location().* == 4) continue;
        check(n > 0, "receive failed");
        at += @intCast(n);
    }
}
fn parse(value: [*:0]const u8) usize {
    const bytes = std.mem.span(value);
    check(bytes.len != 0, "empty argument");
    var result: usize = 0;
    for (bytes) |b| {
        check(b >= '0' and b <= '9', "invalid integer");
        const a = @mulWithOverflow(result, 10);
        check(a[1] == 0, "integer overflow");
        const v = @addWithOverflow(a[0], b - '0');
        check(v[1] == 0, "integer overflow");
        result = v[0];
    }
    return result;
}
inline fn expected(size: usize, id: u64) u64 {
    return (size - 1) * 91 + id % 251;
}
inline fn produce(bytes: []u8, id: u64, full: bool) void {
    if (full) @memset(bytes, 91);
    bytes[0] = @intCast(id % 251);
}
fn compare(a: *const anyopaque, b: *const anyopaque) callconv(.c) c_int {
    const x: *const f64 = @ptrCast(@alignCast(a));
    const y: *const f64 = @ptrCast(@alignCast(b));
    return if (x.* < y.*) -1 else if (x.* > y.*) 1 else 0;
}
inline fn receive(comptime C: type, input: *C.Receiver) C.Incoming {
    while (true) {
        if (input.tryReceive() catch @panic("invalid descriptor")) |loan| return loan;
        std.atomic.spinLoopHint();
    }
}

pub fn run(comptime width: usize, argc: c_int, argv: [*][*:0]u8) c_int {
    if (argc == 3 and std.mem.eql(u8, std.mem.span(argv[1]), "--interop")) {
        @import("interop.zig").run(width, argv[2]) catch |err| {
            _ = printf("Zig interop error: %s\n", @errorName(err).ptr);
            return 1;
        };
        return 0;
    }
    execute(width, argc, argv) catch |err| {
        _ = printf("Zig benchmark error: %s\n", @errorName(err).ptr);
        return 1;
    };
    return 0;
}
fn execute(comptime width: usize, argc: c_int, argv: [*][*:0]u8) !void {
    const C = ipc.Channel(width);
    check(argc == 7, "usage: benchmark MODE BYTES WINDOW ROUNDS HOST_CPU WORKER_CPU");
    const mode = std.mem.span(argv[1]);
    check(std.mem.eql(u8, mode, "ipc-copy") or std.mem.eql(u8, mode, "ipc-direct"), "invalid mode");
    const direct = std.mem.eql(u8, mode, "ipc-direct");
    const size = parse(argv[2]);
    const window = parse(argv[3]);
    const rounds = parse(argv[4]);
    const host = parse(argv[5]);
    const worker = parse(argv[6]);
    check(size > 0 and size <= 1048576 and window > 0 and window <= 64 and rounds > 0 and rounds <= 10000000 and host != worker, "invalid dimensions");
    pin(host);
    const arena = @max(ipc.default_arena_bytes, ((size + 63) & ~@as(usize, 63)) * window);
    var mapping = try C.Mapping.create(arena);
    defer mapping.deinit();
    const source_ptr = malloc(size * window) orelse return error.OutOfMemory;
    defer free(source_ptr);
    const source = @as([*]u8, @ptrCast(source_ptr))[0 .. size * window];
    @memset(source, 91);
    var sockets: [2]c_int = undefined;
    check(socketpair(1, 1, 0, &sockets) == 0, "socketpair");
    const warmup = @min(1000, rounds);
    _ = alarm(90);
    const parent = getpid();
    const child = fork();
    check(child >= 0, "fork");
    if (child == 0) {
        check(prctl(1, @as(c_int, 9)) == 0 and getppid() == parent, "parent died");
        _ = close(sockets[0]);
        pin(worker);
        var attached = try C.Mapping.attach(mapping.fd);
        mapping.deinit();
        var input = try C.Receiver.init(try attached.view(0));
        var output = try C.Sender.init(try attached.view(1));
        sendAll(sockets[1], "R");
        var cpu_start: f64 = 0;
        for (0..warmup + rounds) |round| {
            if (round == warmup) cpu_start = seconds(2);
            for (0..window) |_| {
                var incoming = receive(C, &input);
                defer incoming.deinit();
                const id = incoming.id;
                check(id >= round * window and id < (round + 1) * window, "wrong request ID");
                check(incoming.bytes().len == size, "wrong request length");
                const sum = full_checksum(incoming.bytes().ptr, incoming.bytes().len);
                check(sum == expected(size, id), "payload mismatch");
                incoming.release();
                const reply = [2]u64{ id, sum };
                const bytes = std.mem.asBytes(&reply);
                while (!output.trySend(bytes, id)) std.atomic.spinLoopHint();
            }
        }
        const used = seconds(2) - cpu_start;
        sendAll(sockets[1], std.mem.asBytes(&used));
        _exit(0);
    }
    _ = close(sockets[1]);
    defer _ = close(sockets[0]);
    var output = try C.Sender.init(try mapping.view(0));
    var input = try C.Receiver.init(try mapping.view(1));
    var ready: [1]u8 = undefined;
    receiveAll(sockets[0], &ready);
    check(ready[0] == 'R', "handshake");
    const sample_ptr = malloc(rounds * @sizeOf(f64)) orelse return error.OutOfMemory;
    defer free(sample_ptr);
    const samples = @as([*]f64, @ptrCast(@alignCast(sample_ptr)))[0..rounds];
    var cpu_start: f64 = 0;
    var start: u64 = 0;
    for (0..warmup + rounds) |round| {
        if (round == warmup) {
            cpu_start = seconds(2);
            start = nanos();
        }
        const batch_start = nanos();
        for (0..window) |i| {
            const id = round * window + i;
            if (direct) {
                var outgoing = while (true) {
                    if (output.tryAllocate(size)) |b| break b;
                    std.atomic.spinLoopHint();
                };
                defer outgoing.deinit();
                produce(outgoing.bytes(), id, true);
                while (!outgoing.commit(id)) std.atomic.spinLoopHint();
            } else {
                const bytes = source[i * size ..][0..size];
                produce(bytes, id, false);
                while (!output.trySend(bytes, id)) std.atomic.spinLoopHint();
            }
        }
        var seen: [64]bool = @splat(false);
        for (0..window) |_| {
            var reply = receive(C, &input);
            defer reply.deinit();
            check(reply.bytes().len == 16, "wrong reply length");
            var value: [2]u64 = undefined;
            @memcpy(std.mem.asBytes(&value), reply.bytes());
            const id = value[0];
            check(reply.id == id, "reply descriptor mismatch");
            const first = round * window;
            check(id >= first and id < first + window, "reply outside batch");
            check(!seen[id - first], "duplicate reply");
            seen[id - first] = true;
            check(value[1] == expected(size, id), "reply checksum mismatch");
            reply.release();
        }
        if (round >= warmup) samples[round - warmup] = @as(f64, @floatFromInt(nanos() - batch_start)) * 1e-3;
    }
    const elapsed = @as(f64, @floatFromInt(nanos() - start)) * 1e-9;
    const host_used = seconds(2) - cpu_start;
    var worker_used: f64 = undefined;
    receiveAll(sockets[0], std.mem.asBytes(&worker_used));
    var status: c_int = 0;
    check(waitpid(child, &status, 0) == child and status == 0, "worker failed");
    qsort(samples.ptr, samples.len, @sizeOf(f64), compare);
    const calls = rounds * window;
    const count: f64 = @floatFromInt(calls);
    _ = printf("{\"mode\":\"%s\",\"bytes\":%zu,\"window\":%zu,\"queue_slots\":%zu,\"rounds\":%zu,\"seconds\":%.9f,\"calls_per_second\":%.9f,\"batch_p50_us\":%.9f,\"batch_p99_us\":%.9f,\"cpu_us_per_call\":%.9f,\"host_cpu_seconds\":%.9f,\"worker_cpu_seconds\":%.9f,\"validated_calls\":%zu}\n", argv[1], size, window, @as(usize, width), rounds, elapsed, count / elapsed, samples[samples.len / 2], samples[@min(samples.len - 1, samples.len * 99 / 100)], (host_used + worker_used) * 1e6 / count, host_used, worker_used, calls);
}

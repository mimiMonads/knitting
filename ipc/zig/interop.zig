// SPDX-License-Identifier: Apache-2.0
// Called by benchmark32/64 entry points when --interop CPP_PEER is supplied.
const std = @import("std");
const ipc = @import("ipc.zig");
extern "c" fn fork() c_int;
extern "c" fn dup2(c_int, c_int) c_int;
extern "c" fn execl([*:0]const u8, [*:0]const u8, ...) c_int;
extern "c" fn _exit(c_int) noreturn;
extern "c" fn waitpid(c_int, *c_int, c_int) c_int;
extern "c" fn alarm(c_uint) c_uint;
pub fn run(comptime width: usize, peer: [*:0]const u8) !void {
    const C = ipc.Channel(width);
    var m = try C.Mapping.create(ipc.default_arena_bytes);
    defer m.deinit();
    _ = alarm(20);
    const child = fork();
    if (child < 0) return error.ForkFailed;
    if (child == 0) {
        if (dup2(m.fd, 198) != 198) _exit(1);
        _ = execl(peer, peer, @as(?*const anyopaque, null));
        _exit(1);
    }
    var s = try C.Sender.init(try m.view(0));
    var r = try C.Receiver.init(try m.view(1));
    const sizes = [_]usize{ 0, 8, 64, 512, 513, 4096, 1048576 };
    const source = try std.heap.page_allocator.alloc(u8, sizes[sizes.len - 1]);
    defer std.heap.page_allocator.free(source);
    for (0..2) |strategy| {
        for (sizes, 0..) |size, index| {
            const id = strategy * sizes.len + index;
            if (strategy == 0) {
                var outgoing = s.tryAllocate(size) orelse return error.AllocationFailed;
                defer outgoing.deinit();
                @memset(outgoing.bytes(), @intCast(id));
                if (!outgoing.commit(id)) return error.CommitFailed;
            } else {
                @memset(source[0..size], @intCast(id));
                if (!s.trySend(source[0..size], id)) return error.SendFailed;
            }
            var incoming = while (true) {
                if (try r.tryReceive()) |b| break b;
                std.atomic.spinLoopHint();
            };
            defer incoming.deinit();
            if (incoming.id != id or incoming.bytes().len != size or !std.mem.allEqual(u8, incoming.bytes(), @intCast(id))) return error.PayloadMismatch;
        }
    }
    var status: c_int = 0;
    if (waitpid(child, &status, 0) != child or status != 0) return error.PeerFailed;
}

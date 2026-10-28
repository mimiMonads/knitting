// SPDX-License-Identifier: Apache-2.0
//! Linux SPSC buffer channel, version-2 C++ mapping ABI.
//! Endpoints and owned loans must not be copied. Use defer loan.deinit().
const std = @import("std");
const builtin = @import("builtin");
extern "c" fn memfd_create([*:0]const u8, c_uint) c_int;
extern "c" fn ftruncate(c_int, i64) c_int;
extern "c" fn lseek(c_int, i64, c_int) i64;
extern "c" fn fcntl(c_int, c_int, ...) c_int;
extern "c" fn close(c_int) c_int;
extern "c" fn mmap(?*anyopaque, usize, c_int, c_int, c_int, i64) ?*anyopaque;
extern "c" fn munmap(*anyopaque, usize) c_int;

pub const inline_bytes = 512;
pub const default_arena_bytes = 4 * 1024 * 1024;
const max_arena_bytes = 1024 * 1024 * 1024;
const magic = 0x314350494e544e4b;
pub const Error = error{ InvalidArena, SystemCall, InvalidMapping, InvalidDirection, InvalidDescriptor, RecursiveReceive };
fn require(ok: bool, comptime message: []const u8) void {
    if (!ok) @panic(message);
}

pub fn Channel(comptime queue_slots: usize) type {
    if (queue_slots != 32 and queue_slots != 64) @compileError("queue slots must be 32 or 64");
    if (builtin.os.tag != .linux or @sizeOf(usize) != 8 or builtin.cpu.arch.endian() != .little) @compileError("requires 64-bit little-endian Linux");
    return struct {
        pub const slots = queue_slots;
        pub const Mask = if (queue_slots == 32) u32 else u64;
        const Shift = std.math.Log2Int(Mask);
        pub const QueueWord = extern struct { bits: Mask align(64), padding: [64 - @sizeOf(Mask)]u8 };
        pub const RegionWords = extern struct { bits: [2]u32 align(64), padding: [56]u8 };
        pub const Controls = extern struct { published: QueueWord, retired: QueueWord, regions_published: RegionWords, regions_retired: RegionWords };
        pub const Descriptor = extern struct { id: u64 align(64), offset: u32, length: u32, region: u32, storage: u32, reserved: [40]u8 };
        pub const Slot = extern struct { bytes: [inline_bytes]u8 align(64), descriptor: Descriptor };
        pub const Lane = extern struct { control: Controls, entries: [queue_slots]Slot };
        pub const Header = extern struct { magic: u64 align(64), version: u32, arena_bytes: u32, mapping_bytes: u64, ready: u32, queue_slot_count: u32, reserved: [32]u8 };
        comptime {
            std.debug.assert(@sizeOf(Header) == 64 and @alignOf(Header) == 64);
            std.debug.assert(@sizeOf(Controls) == 256 and @alignOf(Controls) == 64);
            std.debug.assert(@sizeOf(Descriptor) == 64 and @alignOf(Descriptor) == 64);
            std.debug.assert(@sizeOf(Slot) == 576 and @offsetOf(Slot, "descriptor") == 512);
            std.debug.assert(@sizeOf(Lane) == 256 + queue_slots * 576 and @alignOf(Lane) == 64);
            std.debug.assert(@offsetOf(Lane, "entries") == 256);
            std.debug.assert(@offsetOf(Controls, "retired") == 64);
            std.debug.assert(@offsetOf(Controls, "regions_published") == 128);
            std.debug.assert(@offsetOf(Controls, "regions_retired") == 192);
            std.debug.assert(@offsetOf(Header, "ready") == 24 and @offsetOf(Header, "queue_slot_count") == 28);
            std.debug.assert(@offsetOf(Descriptor, "offset") == 8 and @offsetOf(Descriptor, "length") == 12);
            std.debug.assert(@offsetOf(Descriptor, "region") == 16 and @offsetOf(Descriptor, "storage") == 20);
        }
        inline fn bit(index: u32) Mask {
            return @as(Mask, 1) << @as(Shift, @intCast(index));
        }
        inline fn regionBit(index: u32) u32 {
            return @as(u32, 1) << @as(u5, @truncate(index));
        }
        fn mappingBytes(arena: usize) usize {
            return 64 + 2 * (@sizeOf(Lane) + arena);
        }
        pub const Mapping = struct {
            address: [*]align(64) u8,
            length: usize,
            fd: c_int,
            pub fn create(arena: usize) Error!Mapping {
                if (arena == 0 or arena > max_arena_bytes or arena % 64 != 0) return error.InvalidArena;
                const fd = memfd_create("knitting-ipc-zig", 1);
                if (fd < 0) return error.SystemCall;
                errdefer _ = close(fd);
                const length = mappingBytes(arena);
                if (ftruncate(fd, @intCast(length)) != 0) return error.SystemCall;
                var result = try map(fd, length);
                // A new memfd is zero-filled. Publish after initializing the ABI.
                const h = result.header();
                h.magic = magic;
                h.version = 2;
                h.arena_bytes = @intCast(arena);
                h.mapping_bytes = length;
                h.queue_slot_count = queue_slots;
                @atomicStore(u32, &h.ready, 1, .release);
                return result;
            }
            /// Trusted fresh mapping only. Across processes, use each lane's
            /// sender and receiver exactly once. Never truncate a live mapping.
            pub fn attach(source_fd: c_int) Error!Mapping {
                const fd = fcntl(source_fd, 1030, @as(c_int, 0)); // F_DUPFD_CLOEXEC
                if (fd < 0) return error.SystemCall;
                errdefer _ = close(fd);
                const length = lseek(fd, 0, 2);
                if (length < 64 or length > mappingBytes(max_arena_bytes)) return error.InvalidMapping;
                var result = try map(fd, @intCast(length));
                errdefer _ = munmap(result.address, result.length);
                const h = result.header();
                if (@atomicLoad(u32, &h.ready, .acquire) != 1 or h.magic != magic or h.version != 2 or
                    h.arena_bytes == 0 or h.arena_bytes > max_arena_bytes or h.arena_bytes % 64 != 0 or
                    h.queue_slot_count != queue_slots or h.mapping_bytes != result.length or mappingBytes(h.arena_bytes) != result.length) return error.InvalidMapping;
                return result;
            }
            fn map(fd: c_int, length: usize) Error!Mapping {
                const raw = mmap(null, length, 3, 1, fd, 0); // shared, read/write
                if (raw == null or @intFromPtr(raw) == std.math.maxInt(usize)) return error.SystemCall;
                return .{ .address = @ptrCast(@alignCast(raw.?)), .length = length, .fd = fd };
            }
            fn header(self: *const Mapping) *Header {
                return @ptrCast(self.address);
            }
            pub fn view(self: *const Mapping, direction: usize) Error!View {
                if (direction > 1) return error.InvalidDirection;
                const arena = self.header().arena_bytes;
                const lane: *Lane = @ptrCast(@alignCast(self.address + 64 + direction * (@sizeOf(Lane) + arena)));
                return .{ .lane = lane, .arena = self.address[64 + direction * (@sizeOf(Lane) + arena) + @sizeOf(Lane) ..][0..arena] };
            }
            pub fn deinit(self: *Mapping) void {
                _ = munmap(self.address, self.length);
                _ = close(self.fd);
                self.* = undefined;
            }
        };
        pub const View = struct { lane: *Lane, arena: []u8 };
        const Extent = struct { region: u32 = 0, offset: u32 = 0, capacity: u32 = 0 };
        pub const Reclamation = enum { eager, on_pressure };
        pub const Sender = struct {
            view: View,
            policy: Reclamation = .eager,
            published: Mask = 0,
            retired: Mask = 0,
            reserved: Mask = 0,
            region_published: [2]u32 = .{ 0, 0 },
            used: [2]u32 = .{ 0, 0 },
            extents: [64]Extent = @splat(.{}),
            count: usize = 0,
            pub fn init(view: View) Error!Sender {
                if (view.arena.len == 0 or view.arena.len > max_arena_bytes or view.arena.len % 64 != 0 or @intFromPtr(view.arena.ptr) % 64 != 0) return error.InvalidArena;
                return .{ .view = view };
            }
            inline fn freeSlot(self: *Sender) ?u32 {
                var free = ~((self.published ^ self.retired) | self.reserved);
                if (free == 0) {
                    self.retired = @atomicLoad(Mask, &self.view.lane.control.retired.bits, .acquire);
                    free = ~((self.published ^ self.retired) | self.reserved);
                }
                if (free == 0) return null;
                return @intCast(queue_slots - 1 - @clz(free));
            }
            fn reconcile(self: *Sender) void {
                var freed = [2]u32{ 0, 0 };
                for (0..2) |w| {
                    if (self.used[w] == 0) continue;
                    const retired = @atomicLoad(u32, &self.view.lane.control.regions_retired.bits[w], .acquire);
                    freed[w] = self.used[w] & ~(self.region_published[w] ^ retired);
                    self.used[w] &= ~freed[w];
                }
                var write: usize = 0;
                for (self.extents[0..self.count]) |e| {
                    if (freed[e.region >> 5] & regionBit(e.region) == 0) {
                        self.extents[write] = e;
                        write += 1;
                    }
                }
                self.count = write;
            }
            pub inline fn tryAllocate(self: *Sender, size: usize) ?Outgoing {
                if (size <= inline_bytes) {
                    const index = self.freeSlot() orelse return null;
                    self.reserved |= bit(index);
                    return .{ .owner = self, .storage = 0, .index = index, .offset = 0, .payload = self.view.lane.entries[index].bytes[0..size] };
                }
                return self.allocateArena(size);
            }
            fn allocateArena(self: *Sender, size: usize) ?Outgoing {
                if (size > self.view.arena.len) return null;
                const capacity: u32 = @intCast((size + 63) & ~@as(usize, 63));
                var offset: u32 = if (self.count != 0) self.extents[self.count - 1].offset + self.extents[self.count - 1].capacity else 0;
                var insert = self.count;
                if (self.policy == .eager or self.count == 64 or @as(usize, offset) + capacity > self.view.arena.len) {
                    self.reconcile();
                    if (self.count == 64) return null;
                    offset = 0;
                    insert = 0;
                    while (insert < self.count) : (insert += 1) {
                        const e = self.extents[insert];
                        if (e.offset - offset >= capacity) break;
                        offset = e.offset + e.capacity;
                    }
                    if (@as(usize, offset) + capacity > self.view.arena.len) return null;
                }
                const word: usize = if (self.used[0] != std.math.maxInt(u32)) 0 else 1;
                const index: u32 = @as(u32, @intCast(word * 32)) + @ctz(~self.used[word]);
                var at = self.count;
                while (at > insert) : (at -= 1) self.extents[at] = self.extents[at - 1];
                self.extents[insert] = .{ .region = index, .offset = offset, .capacity = capacity };
                self.count += 1;
                self.used[word] |= regionBit(index);
                self.region_published[word] ^= regionBit(index);
                @atomicStore(u32, &self.view.lane.control.regions_published.bits[word], self.region_published[word], .release);
                return .{ .owner = self, .storage = 1, .index = index, .offset = offset, .payload = self.view.arena[offset..][0..size] };
            }
            inline fn publish(self: *Sender, slot: u32, storage: u32, region: u32, offset: u32, length: usize, id: u64) void {
                const d = &self.view.lane.entries[slot].descriptor;
                d.id = id;
                d.offset = offset;
                d.length = @intCast(length);
                d.region = region;
                d.storage = storage;
                self.reserved &= ~bit(slot);
                self.published ^= bit(slot);
                @atomicStore(Mask, &self.view.lane.control.published.bits, self.published, .release);
            }
            pub inline fn trySend(self: *Sender, bytes: []const u8, id: u64) bool {
                if (bytes.len > inline_bytes) {
                    var loan = self.tryAllocate(bytes.len) orelse return false;
                    defer loan.deinit();
                    @memcpy(loan.bytes(), bytes);
                    return loan.commit(id);
                }
                const index = self.freeSlot() orelse return false;
                @memcpy(self.view.lane.entries[index].bytes[0..bytes.len], bytes);
                self.publish(index, 0, 0, 0, bytes.len, id);
                return true;
            }
        };
        /// Ownership is a convention: do not copy. deinit cancels unpublished bytes.
        pub const Outgoing = struct {
            owner: ?*Sender,
            storage: u32,
            index: u32,
            offset: u32,
            payload: []u8,
            pub inline fn bytes(self: *Outgoing) []u8 {
                require(self.owner != null, "disowned outgoing loan");
                return self.payload;
            }
            pub inline fn commit(self: *Outgoing, id: u64) bool {
                const s = self.owner orelse @panic("disowned outgoing loan");
                const slot = if (self.storage == 0) self.index else s.freeSlot() orelse return false;
                s.publish(slot, self.storage, if (self.storage == 1) self.index else 0, self.offset, self.payload.len, id);
                self.owner = null;
                return true;
            }
            pub fn deinit(self: *Outgoing) void {
                const s = self.owner orelse return;
                if (self.storage == 0) {
                    s.reserved &= ~bit(self.index);
                    self.owner = null;
                    return;
                }
                const word = self.index >> 5;
                const b = regionBit(self.index);
                s.used[word] &= ~b;
                s.region_published[word] ^= b;
                @atomicStore(u32, &s.view.lane.control.regions_published.bits[word], s.region_published[word], .release);
                var at: usize = 0;
                while (at < s.count and s.extents[at].region != self.index) : (at += 1) {}
                require(at < s.count, "missing cancelled extent");
                while (at + 1 < s.count) : (at += 1) s.extents[at] = s.extents[at + 1];
                s.count -= 1;
                self.owner = null;
            }
        };
        pub const Receiver = struct {
            view: View,
            retired: Mask = 0,
            borrowed: Mask = 0,
            regions: [2]u32 = .{ 0, 0 },
            cursor: u32 = queue_slots - 1,
            batch: bool = false,
            dirty_queue: bool = false,
            dirty_regions: u32 = 0,
            pub fn init(view: View) Error!Receiver {
                if (view.arena.len == 0 or view.arena.len > max_arena_bytes or view.arena.len % 64 != 0 or @intFromPtr(view.arena.ptr) % 64 != 0) return error.InvalidArena;
                return .{ .view = view };
            }
            pub inline fn tryReceive(self: *Receiver) Error!?Incoming {
                if (self.batch) return error.RecursiveReceive;
                const pending = (@atomicLoad(Mask, &self.view.lane.control.published.bits, .acquire) ^ self.retired) & ~self.borrowed;
                if (pending == 0) return null;
                var index = self.cursor;
                while (pending & bit(index) == 0) index = @intCast((@as(usize, index) + queue_slots - 1) % queue_slots);
                return try self.take(index);
            }
            inline fn take(self: *Receiver, index: u32) Error!Incoming {
                const d = self.view.lane.entries[index].descriptor;
                if (d.storage == 0) {
                    if (d.length > inline_bytes or d.offset != 0 or d.region != 0) return error.InvalidDescriptor;
                    self.borrowed |= bit(index);
                } else {
                    if (d.storage != 1 or d.region >= 64 or d.length <= inline_bytes or d.offset % 64 != 0 or @as(u64, d.offset) + d.length > self.view.arena.len) return error.InvalidDescriptor;
                    self.retireSlot(index);
                }
                self.cursor = @intCast((@as(usize, index) + queue_slots - 1) % queue_slots);
                return .{ .owner = self, .storage = d.storage, .index = if (d.storage == 0) index else d.region, .id = d.id, .payload = if (d.storage == 0) self.view.lane.entries[index].bytes[0..d.length] else self.view.arena[d.offset..][0..d.length] };
            }
            inline fn retireSlot(self: *Receiver, index: u32) void {
                self.retired ^= bit(index);
                if (self.batch) self.dirty_queue = true else @atomicStore(Mask, &self.view.lane.control.retired.bits, self.retired, .release);
            }
            pub fn flushRetirements(self: *Receiver) void {
                if (self.dirty_queue) {
                    @atomicStore(Mask, &self.view.lane.control.retired.bits, self.retired, .release);
                    self.dirty_queue = false;
                }
                for (0..2) |word| {
                    if (self.dirty_regions & (@as(u32, 1) << @as(u5, @intCast(word))) != 0) @atomicStore(u32, &self.view.lane.control.regions_retired.bits[word], self.regions[word], .release);
                }
                self.dirty_regions = 0;
            }
            /// Handler takes *Incoming and returns an error union. Retain by
            /// transferring the value to storage and setting loan.owner = null.
            /// Flush before blocking on peer-dependent progress. Errors flush too.
            pub fn drain(self: *Receiver, context: anytype, comptime handler: anytype) !usize {
                if (self.batch) return error.RecursiveReceive;
                self.batch = true;
                defer {
                    self.batch = false;
                    self.flushRetirements();
                }
                var pending = (@atomicLoad(Mask, &self.view.lane.control.published.bits, .acquire) ^ self.retired) & ~self.borrowed;
                var count: usize = 0;
                while (pending != 0) {
                    const lower = pending & (@as(Mask, std.math.maxInt(Mask)) >> @as(Shift, @intCast(queue_slots - 1 - self.cursor)));
                    const candidates = if (lower != 0) lower else pending;
                    const index: u32 = @intCast(queue_slots - 1 - @clz(candidates));
                    var loan = try self.take(index);
                    defer loan.deinit();
                    pending &= ~bit(index);
                    try handler(context, &loan);
                    count += 1;
                }
                return count;
            }
        };
        /// Do not copy; release/deinit toggles retirement at most once per handle.
        pub const Incoming = struct {
            owner: ?*Receiver,
            storage: u32,
            index: u32,
            id: u64,
            payload: []const u8,
            pub inline fn bytes(self: *const Incoming) []const u8 {
                require(self.owner != null, "disowned incoming loan");
                return self.payload;
            }
            pub inline fn release(self: *Incoming) void {
                const r = self.owner orelse return;
                if (self.storage == 0) {
                    r.borrowed &= ~bit(self.index);
                    r.retireSlot(self.index);
                } else {
                    const word = self.index >> 5;
                    r.regions[word] ^= regionBit(self.index);
                    if (r.batch) r.dirty_regions |= @as(u32, 1) << @as(u5, @intCast(word)) else @atomicStore(u32, &r.view.lane.control.regions_retired.bits[word], r.regions[word], .release);
                }
                self.owner = null;
            }
            pub inline fn deinit(self: *Incoming) void {
                self.release();
            }
        };
    };
}

test "queue pressure retained loans and zero length at both widths" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        var m = try C.Mapping.create(1024);
        defer m.deinit();
        var s = try C.Sender.init(try m.view(0));
        var r = try C.Receiver.init(try m.view(0));
        for (0..width) |id| try std.testing.expect(s.trySend(&.{42}, id));
        try std.testing.expect(!s.trySend(&.{}, 99));
        var held: [width]C.Incoming = undefined;
        for (&held) |*loan| loan.* = (try r.tryReceive()).?;
        try std.testing.expect((try r.tryReceive()) == null);
        try std.testing.expect(!s.trySend(&.{}, 99));
        for (&held) |*loan| {
            try std.testing.expectEqual(@as(u8, 42), loan.bytes()[0]);
            loan.release();
            loan.release();
        }
        try std.testing.expect(s.trySend(&.{}, 99));
        var b = (try r.tryReceive()).?;
        defer b.deinit();
        try std.testing.expectEqual(@as(usize, 0), b.bytes().len);
    }
}
test "arena identity pressure and unpublished cancellation" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        var m = try C.Mapping.create(64 * 576);
        defer m.deinit();
        var s = try C.Sender.init(try m.view(0));
        var loans: [64]C.Outgoing = undefined;
        for (&loans) |*loan| loan.* = s.tryAllocate(513).?;
        try std.testing.expect(s.tryAllocate(513) == null);
        loans[20].deinit();
        loans[20] = s.tryAllocate(513).?;
        for (&loans) |*loan| {
            loan.deinit();
            loan.deinit();
        }
        for (0..100) |_| {
            var b = s.tryAllocate(512).?;
            b.deinit();
        }
        try std.testing.expect(s.count == 0 and s.reserved == 0);
    }
}
test "full queue arena commit retry and independent payload retirement" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        var m = try C.Mapping.create(1024);
        defer m.deinit();
        var s = try C.Sender.init(try m.view(0));
        var r = try C.Receiver.init(try m.view(0));
        for (0..width) |id| try std.testing.expect(s.trySend(&.{7}, id));
        var b = s.tryAllocate(513).?;
        defer b.deinit();
        @memset(b.bytes(), 99);
        try std.testing.expect(!b.commit(999));
        var first = (try r.tryReceive()).?;
        first.release();
        try std.testing.expect(b.commit(999));
        var retained: ?C.Incoming = null;
        for (0..width) |_| {
            var incoming = (try r.tryReceive()).?;
            if (incoming.id == 999) retained = incoming else incoming.release();
        }
        var loan = retained.?;
        defer loan.deinit();
        try std.testing.expect(std.mem.allEqual(u8, loan.bytes(), 99));
        try std.testing.expect(s.tryAllocate(513) == null);
        try std.testing.expect(s.trySend(&.{3}, 11));
        var small = (try r.tryReceive()).?;
        small.release();
    }
}
test "fragmentation and both reclamation policies" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        inline for (.{ C.Reclamation.eager, C.Reclamation.on_pressure }) |policy| {
            var m = try C.Mapping.create(3 * 576);
            defer m.deinit();
            var s = try C.Sender.init(try m.view(0));
            s.policy = policy;
            var r = try C.Receiver.init(try m.view(0));
            var held: [3]C.Incoming = undefined;
            const bytes: [513]u8 = @splat(23);
            for (&held, 0..) |*loan, id| {
                try std.testing.expect(s.trySend(&bytes, id));
                loan.* = (try r.tryReceive()).?;
            }
            held[1].release();
            try std.testing.expect(s.tryAllocate(1000) == null);
            var gap = s.tryAllocate(513).?;
            gap.deinit();
            for (&held) |*loan| loan.release();
            for (0..500) |id| {
                try std.testing.expect(s.trySend(&bytes, id));
                var b = (try r.tryReceive()).?;
                try std.testing.expectEqualSlices(u8, &bytes, b.bytes());
                b.release();
            }
        }
    }
}
test "mapping attachment and descriptor validation preserve retirement" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        try std.testing.expectError(error.InvalidArena, C.Mapping.create(0));
        try std.testing.expectError(error.InvalidArena, C.Mapping.create(65));
        var m = try C.Mapping.create(4096);
        defer m.deinit();
        var peer = try C.Mapping.attach(m.fd);
        defer peer.deinit();
        var s = try C.Sender.init(try m.view(0));
        var r = try C.Receiver.init(try peer.view(0));
        try std.testing.expect(s.trySend(&.{42}, 9));
        const v = try m.view(0);
        v.lane.entries[width - 1].descriptor.length = 513;
        try std.testing.expectError(error.InvalidDescriptor, r.tryReceive());
        try std.testing.expectEqual(@as(C.Mask, 0), r.retired);
        v.lane.entries[width - 1].descriptor.length = 1;
        var b = (try r.tryReceive()).?;
        b.release();
        m.header().version = 99;
        try std.testing.expectError(error.InvalidMapping, C.Mapping.attach(m.fd));
        try std.testing.expectError(error.InvalidDirection, m.view(2));
    }
}
test "drain retention and error exit flush" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        var m = try C.Mapping.create(4096);
        defer m.deinit();
        var s = try C.Sender.init(try m.view(0));
        var r = try C.Receiver.init(try m.view(0));
        const Handler = struct {
            fn retain(saved: *?C.Incoming, loan: *C.Incoming) !void {
                if (saved.* == null) {
                    saved.* = loan.*;
                    loan.owner = null;
                }
            }
            fn fail(_: void, _: *C.Incoming) error{HandlerFailed}!void {
                return error.HandlerFailed;
            }
        };
        for (0..width) |id| try std.testing.expect(s.trySend(&.{8}, id));
        var saved: ?C.Incoming = null;
        try std.testing.expectEqual(width, try r.drain(&saved, Handler.retain));
        try std.testing.expect(saved != null);
        var b = saved.?;
        defer b.deinit();
        try std.testing.expectEqual(@as(u8, 8), b.bytes()[0]);
        try std.testing.expect(s.trySend(&.{5}, 99));
        try std.testing.expectError(error.HandlerFailed, r.drain({}, Handler.fail));
        try std.testing.expect(!r.batch and !r.dirty_queue);
        try std.testing.expect(s.trySend(&.{5}, 100));
        var last = (try r.tryReceive()).?;
        last.release();
    }
}

test "64 retained published regions remain independent of free descriptor slots" {
    inline for (.{ 32, 64 }) |width| {
        const C = Channel(width);
        var m = try C.Mapping.create(64 * 576);
        defer m.deinit();
        var s = try C.Sender.init(try m.view(0));
        var r = try C.Receiver.init(try m.view(0));
        var held: [64]C.Incoming = undefined;
        const bytes: [513]u8 = @splat(37);
        for (&held, 0..) |*loan, id| {
            try std.testing.expect(s.trySend(&bytes, id));
            loan.* = (try r.tryReceive()).?;
        }
        try std.testing.expect(s.tryAllocate(513) == null);
        try std.testing.expect(s.trySend(&.{9}, 999));
        var small = (try r.tryReceive()).?;
        small.release();
        held[31].release();
        var replacement = s.tryAllocate(513).?;
        defer replacement.deinit();
        for (&held, 0..) |*loan, id| {
            if (id != 31) try std.testing.expectEqualSlices(u8, &bytes, loan.bytes());
            loan.release();
        }
        try std.testing.expect(s.tryAllocate(m.header().arena_bytes + 1) == null);
    }
}

test "mapping rejects incompatible queue width" {
    var m = try Channel(32).Mapping.create(4096);
    defer m.deinit();
    try std.testing.expectError(error.InvalidMapping, Channel(64).Mapping.attach(m.fd));
}

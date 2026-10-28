// SPDX-License-Identifier: Apache-2.0
pub export fn main(argc: c_int, argv: [*][*:0]u8) c_int {
    return @import("benchmark.zig").run(32, argc, argv);
}

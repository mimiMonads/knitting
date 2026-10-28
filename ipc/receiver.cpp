// SPDX-License-Identifier: Apache-2.0
#include "receiver.hpp"

#include "detail.hpp"

namespace knitting::ipc {
Receiver::Receiver(Lane& lane, std::span<std::byte> arena) : lane_(lane), arena_(arena) {
  detail::validate_arena(arena);
}
void Receiver::flush_retirements() noexcept {
  // Only this endpoint writes these words. Release publishes every final read
  // sequenced before this flush, independently for queue and payload identity.
  if (dirty_queue_) {
    lane_.control.retired.bits.store(retired_, std::memory_order_release);
    dirty_queue_ = false;
  }
  for (unsigned word = 0; word < region_words; ++word) {
    if (dirty_regions_ & (1u << word)) {
      lane_.control.regions_retired.bits[word].store(regions_retired_[word],
                                                     std::memory_order_release);
    }
  }
  dirty_regions_ = 0;
}
void Receiver::refresh_pending() {
  auto published = lane_.control.published.bits.load(std::memory_order_acquire);
  pending_ = (published ^ retired_) & ~borrowed_inline_;
}

}  // namespace knitting::ipc

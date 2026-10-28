// SPDX-License-Identifier: Apache-2.0
#include "knitting_ipc.hpp"
#include <algorithm>
#include <array>
#include <cassert>
#include <signal.h>
int main() {
  using namespace knitting::ipc;
  alarm(15);
  auto mapping = Mapping::attach(198);
  Receiver input(mapping.lane(0), mapping.arena(0));
  Sender output(mapping.lane(1), mapping.arena(1));
  constexpr std::array<std::size_t, 7> sizes{0, 8, 64, 512, 513, 4096, 1048576};
  for (unsigned id = 0; id < 2 * sizes.size(); ++id) {
    std::optional<IncomingBuffer> b;
    while (!(b = input.try_receive())) {}
    assert(b->id() == id);
    assert(b->bytes().size() == sizes[id % sizes.size()]);
    assert(std::all_of(b->bytes().begin(), b->bytes().end(), [id](auto v) { return v == std::byte(id); }));
    if (id < sizes.size()) {
      while (!output.try_send(b->bytes(), id)) {}
    } else {
      auto outgoing = output.try_allocate(b->bytes().size());
      assert(outgoing);
      std::copy(b->bytes().begin(), b->bytes().end(), outgoing->bytes().begin());
      while (!outgoing->commit(id)) {}
    }
  }
}

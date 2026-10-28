// SPDX-License-Identifier: Apache-2.0
// Pointer-queue reproduction versus the buffer IPC API, with real payload work.
// FastForward: Giacomoni/Moseley/Vachharajani, PPoPP 2008 Figure 4.
// This is not the authors' source release. No temporal-slip controller.
#include "support.hpp"
#include <sys/mman.h>
#include <new>

struct alignas(64) PayloadHeader {
  std::uint64_t id = 0, length = 0, sum = 0;
};
struct alignas(64) PayloadRing {
  std::atomic<PayloadHeader*> slots[queue_slots]{};
};
static_assert(std::atomic<PayloadHeader*>::is_always_lock_free);
struct SharedPayloads {
  PayloadRing rings[2];
};
struct PointerEndpoint {
  PayloadRing &out, &in;
  std::size_t write = 0, read = 0;
  bool send(PayloadHeader* value) {
    if (out.slots[write].load(std::memory_order_acquire)) return false;
    out.slots[write].store(value, std::memory_order_release);
    write = (write + 1) & (queue_slots - 1);
    return true;
  }
  PayloadHeader* receive() {
    auto value = in.slots[read].load(std::memory_order_acquire);
    if (value) {
      in.slots[read].store(nullptr, std::memory_order_release);
      read = (read + 1) & (queue_slots - 1);
    }
    return value;
  }
};

struct PayloadView {
  std::uint64_t id;
  std::span<const std::byte> bytes;
};

// Fixed, preallocated pool. A pointer reply gives ownership back to the parent.
// No allocator or independently retained receive buffers are modeled here.
template<bool Direct> struct FastForwardPayload {
  PointerEndpoint endpoint;
  std::byte* pool;
  std::size_t stride, size, window;
  PayloadHeader* current = nullptr;
  std::span<std::byte> allocate(std::size_t index) {
    current = reinterpret_cast<PayloadHeader*>(pool + index * stride);
    return {reinterpret_cast<std::byte*>(current + 1), size};
  }
  void send_request(std::size_t index, std::uint64_t id, std::span<const std::byte> source) {
    if constexpr (!Direct) {
      auto destination = allocate(index);
      std::memcpy(destination.data(), source.data(), size);
    }
    current->id = id;
    current->length = size;
    while (!endpoint.send(current)) relax();
  }
  PayloadView receive_request() {
    while (!(current = endpoint.receive())) relax();
    // Check bounds before dereferencing a received pointer.
    auto address = reinterpret_cast<std::uintptr_t>(current);
    auto base = reinterpret_cast<std::uintptr_t>(pool);
    check(address >= base && address < base + stride * window &&
          (address - base) % stride == 0, "invalid request pointer");
    check(current->length == size, "request length");
    return {current->id, {reinterpret_cast<std::byte*>(current + 1), size}};
  }
  void send_reply(std::uint64_t id, std::uint64_t sum) {
    check(current->id == id, "reply ID");
    current->sum = sum;
    while (!endpoint.send(current)) relax();
  }
  Reply receive_reply() {
    auto request = receive_request();
    return {request.id, current->sum};
  }
};

template<bool Direct> struct IpcPayload {
  Sender out;
  Receiver in;
  std::size_t size;
  std::optional<OutgoingBuffer> outgoing;
  std::optional<IncomingBuffer> incoming;
  std::span<std::byte> allocate(std::size_t) {
    while (!(outgoing = out.try_allocate(size))) relax();
    return outgoing->bytes();
  }
  void send_request(std::size_t, std::uint64_t id, std::span<const std::byte> source) {
    if constexpr (Direct) {
      while (!outgoing->commit(id)) relax();
      outgoing.reset();
    } else {
      while (!out.try_send(source, id)) relax();
    }
  }
  PayloadView receive_request() {
    while (!(incoming = in.try_receive())) relax();
    check(incoming->bytes().size() == size, "request length");
    return {incoming->id(), incoming->bytes()};
  }
  void send_reply(std::uint64_t id, std::uint64_t sum) {
    incoming->release();
    incoming.reset();
    Reply reply{id, sum};
    while (!out.try_send(std::as_bytes(std::span(&reply, 1)), id)) relax();
  }
  Reply receive_reply() {
    while (!(incoming = in.try_receive())) relax();
    check(incoming->bytes().size() == sizeof(Reply), "reply length");
    Reply reply;
    std::memcpy(&reply, incoming->bytes().data(), sizeof(reply));
    check(incoming->id() == reply.id, "reply descriptor");
    incoming->release();
    incoming.reset();
    return reply;
  }
};

template<bool Direct, class Endpoint>
#if defined(__GNUC__) || defined(__clang__)
__attribute__((flatten))
#endif
void exchange(Endpoint& endpoint, bool worker, std::size_t size, std::size_t window,
              std::uint64_t rounds, int socket) {
  // Limit warmup payload work at large sizes, while warming tiny-message paths.
  auto warmup = std::min<std::uint64_t>(2000, std::max<std::uint64_t>(8, 1048576 / (size * window)));
  std::vector<std::byte> source(size * window);
  double cpu_start = 0;
  Clock::time_point start;
  for (std::uint64_t round = 0; round < warmup + rounds; ++round) {
    if (round == warmup) {
      char ready = 'R';
      if (worker) {
        send_all(socket, &ready, 1);
        receive_all(socket, &ready, 1);
      } else {
        receive_all(socket, &ready, 1);
        send_all(socket, &ready, 1);
      }
      cpu_start = cpu_seconds();
      start = Clock::now();
    }
    auto first = round * window;
    if (!worker) {
      for (std::size_t i = 0; i < window; ++i) {
        auto bytes = std::span(source).subspan(i * size, size);
        if constexpr (Direct) bytes = endpoint.allocate(i);
        produce(bytes, first + i, true); // Both paths write every byte.
        endpoint.send_request(i, first + i, bytes);
      }
    }
    std::uint64_t seen = 0;
    for (std::size_t i = 0; i < window; ++i) {
      if (worker) {
        auto request = endpoint.receive_request();
        check(request.id >= first && request.id < first + window, "request ID");
        auto bit = std::uint64_t{1} << (request.id - first);
        check(!(seen & bit), "duplicate request");
        seen |= bit;
        auto sum = checksum(request.bytes);
        check(sum == expected(size, request.id), "payload checksum");
        endpoint.send_reply(request.id, sum);
      } else {
        auto reply = endpoint.receive_reply();
        check(reply.id >= first && reply.id < first + window, "reply ID");
        auto bit = std::uint64_t{1} << (reply.id - first);
        check(!(seen & bit), "duplicate reply");
        seen |= bit;
        check(reply.checksum == expected(size, reply.id), "reply checksum");
      }
    }
  }
  auto seconds = std::chrono::duration<double>(Clock::now() - start).count();
  auto used = cpu_seconds() - cpu_start;
  if (worker) {
    send_all(socket, &used, sizeof(used));
  } else {
    double worker_used;
    receive_all(socket, &worker_used, sizeof(worker_used));
    auto calls = rounds * window;
    std::cout << "\"calls\":" << calls << ",\"seconds\":" << seconds
              << ",\"calls_per_second\":" << calls / seconds
              << ",\"payload_gb_per_second\":" << calls / seconds * size / 1e9
              << ",\"amortized_ns\":" << seconds * 1e9 / calls
              << ",\"cpu_wall_ratio\":" << (used + worker_used) / seconds;
  }
}

template<bool Direct>
#if defined(__GNUC__) || defined(__clang__)
__attribute__((flatten))
#endif
void dispatch(bool fastforward, bool worker, Mapping& mapping, SharedPayloads& shared,
              std::byte* pool, std::size_t stride, std::size_t size, std::size_t window,
              std::uint64_t rounds, int socket) {
  unsigned out = worker ? 1 : 0, in = out ^ 1;
  if (fastforward) {
    FastForwardPayload<Direct> endpoint{{shared.rings[out], shared.rings[in]}, pool, stride, size, window};
    exchange<Direct>(endpoint, worker, size, window, rounds, socket);
  } else {
    IpcPayload<Direct> endpoint{Sender(mapping.lane(out), mapping.arena(out)),
                                Receiver(mapping.lane(in), mapping.arena(in)), size, {}, {}};
    exchange<Direct>(endpoint, worker, size, window, rounds, socket);
  }
}

int main(int argc, char** argv) try {
  check(argc == 7, "usage: fastforward-payload MODE BYTES WINDOW ROUNDS HOST_CPU WORKER_CPU");
  std::string mode = argv[1];
  check(mode == "ff-copy" || mode == "ff-direct" || mode == "ipc-copy" || mode == "ipc-direct", "mode");
  auto size = std::stoull(argv[2]), window = std::stoull(argv[3]), rounds = std::stoull(argv[4]);
  check(size >= 8 && size <= 65536 && window && window <= queue_slots && rounds && rounds <= 100000000,
        "dimensions");
  int host_cpu = std::stoi(argv[5]), worker_cpu = std::stoi(argv[6]);
  check(host_cpu != worker_cpu, "distinct CPUs required");
  pin(host_cpu);
  auto mapping = Mapping::create();
  auto stride = sizeof(PayloadHeader) + ((size + 63) & ~std::size_t{63});
  auto mapping_bytes = sizeof(SharedPayloads) + stride * window;
  void* memory = mmap(nullptr, mapping_bytes, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  check(memory != MAP_FAILED, "mmap");
  auto& shared = *new(memory) SharedPayloads{};
  auto pool = reinterpret_cast<std::byte*>(memory) + sizeof(SharedPayloads);
  for (std::size_t i = 0; i < window; ++i) new(pool + i * stride) PayloadHeader{};
  int sockets[2];
  check(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) == 0, "socketpair");
  alarm(60);
  auto parent = getpid(), child = fork();
  check(child >= 0, "fork");
  bool worker = child == 0;
  if (worker) check(prctl(PR_SET_PDEATHSIG, SIGKILL) == 0 && getppid() == parent, "parent died");
  pin(worker ? worker_cpu : host_cpu);
  close(sockets[worker ? 0 : 1]);
  int socket = sockets[worker ? 1 : 0];
  if (!worker) std::cout << "{\"mode\":\"" << mode << "\",\"bytes\":" << size
                         << ",\"window\":" << window << ",\"queue_slots\":" << queue_slots << ',';
  if (mode.ends_with("direct")) {
    dispatch<true>(mode.starts_with("ff-"), worker, mapping, shared, pool, stride, size, window, rounds, socket);
  } else {
    dispatch<false>(mode.starts_with("ff-"), worker, mapping, shared, pool, stride, size, window, rounds, socket);
  }
  if (worker) _exit(0);
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0, "worker failed");
  std::cout << "}\n";
  close(socket);
  shared.~SharedPayloads();
  munmap(memory, mapping_bytes);
  return 0;
} catch (const std::exception& error) {
  std::cerr << error.what() << '\n';
  return 1;
}

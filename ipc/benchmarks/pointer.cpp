// SPDX-License-Identifier: Apache-2.0
// FastForward algorithm reproduction, NOT the authors' original source release.
// Giacomoni/Moseley/Vachharajani, PPoPP 2008, Figure 4. Atomic acquire/release
// makes pointer payload publication valid in C++20. No temporal-slip tuning.
#include "support.hpp"
#include <sys/mman.h>
#include <new>

struct alignas(64) PointerRing {
  std::atomic<std::uint64_t*> slots[queue_slots]{};
};
static_assert(std::atomic<std::uint64_t*>::is_always_lock_free);
struct SharedPointers {
  PointerRing rings[2];
  alignas(64) std::uint64_t values[queue_slots]{};
};

struct FastForward {
  PointerRing &out, &in;
  std::size_t write = 0, read = 0; // Endpoint private, never shared.
  bool send(std::uint64_t* value) {
    if (out.slots[write].load(std::memory_order_acquire)) return false;
    out.slots[write].store(value, std::memory_order_release);
    write = (write + 1) & (queue_slots - 1);
    return true;
  }
  std::uint64_t* receive() {
    auto value = in.slots[read].load(std::memory_order_acquire);
    if (value) {
      in.slots[read].store(nullptr, std::memory_order_release);
      read = (read + 1) & (queue_slots - 1);
    }
    return value;
  }
};

template<bool Direct> struct BufferIpc {
  Sender out;
  Receiver in;
  bool send(std::uint64_t* value) {
    if constexpr (Direct) {
      auto loan = out.try_allocate(sizeof(value));
      if (!loan) return false;
      std::memcpy(loan->bytes().data(), &value, sizeof(value));
      return loan->commit(0);
    } else {
      return out.try_send(std::as_bytes(std::span(&value, 1)), 0);
    }
  }
  std::uint64_t* receive() {
    auto loan = in.try_receive();
    if (!loan) return nullptr;
    check(loan->bytes().size() == sizeof(std::uint64_t*), "pointer length");
    std::uint64_t* value;
    std::memcpy(&value, loan->bytes().data(), sizeof(value));
    loan->release();
    return value;
  }
};

template<class Endpoint>
#if defined(__GNUC__) || defined(__clang__)
__attribute__((flatten))
#endif
void exchange(Endpoint& endpoint, SharedPointers& shared, bool worker,
              std::uint64_t rounds, std::size_t window, int socket) {
  constexpr std::uint64_t warmup = 2000;
  double cpu_start = 0;
  Clock::time_point start;
  for (std::uint64_t round = 0; round < warmup + rounds; ++round) {
    if (round == warmup) {
      // Synchronize measurement boundaries after both finish warmup.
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
    if (!worker) {
      for (std::size_t i = 0; i < window; ++i) {
        shared.values[i] = round * window + i + 1;
        while (!endpoint.send(&shared.values[i])) relax();
      }
    }
    std::uint64_t seen = 0;
    for (std::size_t i = 0; i < window; ++i) {
      std::uint64_t* value;
      while (!(value = endpoint.receive())) relax();
      auto address = reinterpret_cast<std::uintptr_t>(value);
      auto base = reinterpret_cast<std::uintptr_t>(shared.values);
      check(address >= base && address < base + window * sizeof(*value) &&
            (address - base) % sizeof(*value) == 0, "invalid pointer");
      auto index = (address - base) / sizeof(*value);
      auto bit = std::uint64_t{1} << index;
      check(!(seen & bit), "duplicate pointer");
      seen |= bit;
      check(*value == round * window + index + 1, "stale pointed-to payload");
      if (worker) while (!endpoint.send(value)) relax();
    }
  }
  double seconds = std::chrono::duration<double>(Clock::now() - start).count();
  double used = cpu_seconds() - cpu_start;
  if (worker) {
    send_all(socket, &used, sizeof(used));
  } else {
    double worker_used;
    receive_all(socket, &worker_used, sizeof(worker_used));
    auto calls = rounds * window;
    std::cout << "\"calls\":" << calls << ",\"seconds\":" << seconds
              << ",\"calls_per_second\":" << calls / seconds
              << ",\"amortized_ns\":" << seconds * 1e9 / calls
              << ",\"cpu_wall_ratio\":" << (used + worker_used) / seconds;
  }
}

int main(int argc, char** argv) try {
  check(argc == 6, "usage: pointer MODE WINDOW ROUNDS HOST_CPU WORKER_CPU");
  std::string mode = argv[1];
  check(mode == "fastforward" || mode == "ipc-copy" || mode == "ipc-direct", "mode");
  auto window = std::stoull(argv[2]), rounds = std::stoull(argv[3]);
  check(window && window <= queue_slots && rounds && rounds <= 100000000, "dimensions");
  int host_cpu = std::stoi(argv[4]), worker_cpu = std::stoi(argv[5]);
  check(host_cpu != worker_cpu, "distinct CPUs required");
  pin(host_cpu);
  auto mapping = Mapping::create();
  void* memory = mmap(nullptr, sizeof(SharedPointers), PROT_READ | PROT_WRITE,
                      MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  check(memory != MAP_FAILED, "mmap");
  auto& shared = *new(memory) SharedPointers{};
  int sockets[2];
  check(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) == 0, "socketpair");
  alarm(60);
  auto parent = getpid();
  auto child = fork();
  check(child >= 0, "fork");
  bool worker = child == 0;
  if (worker) check(prctl(PR_SET_PDEATHSIG, SIGKILL) == 0 && getppid() == parent, "parent died");
  pin(worker ? worker_cpu : host_cpu);
  close(sockets[worker ? 0 : 1]);
  int socket = sockets[worker ? 1 : 0];
  unsigned outgoing = worker ? 1 : 0, incoming = outgoing ^ 1;
  if (!worker) std::cout << "{\"mode\":\"" << mode << "\",\"window\":" << window
                         << ",\"queue_slots\":" << queue_slots << ',';
  if (mode == "fastforward") {
    FastForward endpoint{shared.rings[outgoing], shared.rings[incoming]};
    exchange(endpoint, shared, worker, rounds, window, socket);
  } else if (mode == "ipc-copy") {
    BufferIpc<false> endpoint{Sender(mapping.lane(outgoing), mapping.arena(outgoing)),
                              Receiver(mapping.lane(incoming), mapping.arena(incoming))};
    exchange(endpoint, shared, worker, rounds, window, socket);
  } else {
    BufferIpc<true> endpoint{Sender(mapping.lane(outgoing), mapping.arena(outgoing)),
                             Receiver(mapping.lane(incoming), mapping.arena(incoming))};
    exchange(endpoint, shared, worker, rounds, window, socket);
  }
  if (worker) _exit(0);
  int status;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0,
        "worker failed");
  std::cout << "}\n";
  close(socket);
  shared.~SharedPointers();
  munmap(memory, sizeof(SharedPointers));
  return 0;
} catch (const std::exception& error) {
  std::cerr << error.what() << '\n';
  return 1;
}

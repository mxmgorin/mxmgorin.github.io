retsurf used to ship three binaries for ARM handhelds: one for each of the Cortex-A35, A53 and A55. I defended that approach in [[retsurf-performance|my post about 1 GB handhelds]]. The A55 implements ARMv8.2, and code compiled for it can use instructions that older cores lack, most notably LSE atomics. So each core got its own build, and the launcher picked one based on `/proc/cpuinfo`.

Today, there is one binary, built for the oldest core. On the A55, it runs a layout benchmark 6.7% faster than the build specifically tuned for that core. It gets there by *not* using the instructions that build was designed to use.

I found this by accident, while benchmarking something else.

## An unexpected benchmark result

I was on the Miyoo Flip, a Rockchip RK3566 with four in-order Cortex-A55 cores, benchmarking a Servo change to premultiplication: multiplying RGBA by alpha, a step every decoded image goes through. retsurf's three AArch64 binaries differed only in `-C target-cpu`, so I built the benchmark three ways: `generic`, `cortex-a53` and `cortex-a55`. I expected the A55 tuning to win on an A55.

The premultiply timings were within noise of each other. But the benchmark also timed 5 million `Arc` clone-and-drop pairs. There, `generic` took 504 ms and `cortex-a55` took 983 ms.

The build tuned for this exact core took almost twice as long just to count references.

## Two ways to add one

ARMv8.0 has one way to implement `counter += 1` atomically: a retry loop using an exclusive load and store, ARM's version of load-linked/store-conditional (LL/SC).

```asm
retry:
  ldxr  x0, [addr]      // load, and mark the address
  add   x0, x0, #1
  stxr  w1, x0, [addr]  // store only if nobody wrote since
  cbnz  w1, retry
```

ARMv8.1 introduced LSE (Large System Extensions), where a single instruction, `ldadd`, does the whole operation. LSE was designed for many-core servers, where dozens of cores competing over one cache line can repeatedly retry their loops and starve each other. It's also what `cortex-a55` tells LLVM to emit inline for every atomic operation.

I timed both sequences on the Flip in a separate probe, with and without acquire/release ordering, using inline assembly to prevent the compiler from changing the instructions. Each ran 20 million operations; I took the best of five runs:

| ns per op | relaxed | acquire/release |
| --- | --- | --- |
| LL/SC loop (`ldxr`/`stxr`) | 13 | 14 |
| LSE (`ldadd`) | ~100 | ~102 |

One uncontended `ldadd` takes as long as seven LL/SC loops.

A plausible explanation lies in where the operation executes. An A55 can perform an atomic either "near", by taking the cache line into its own L1 and adding there, or "far", by sending the add out of the core and waiting for the result. Which path it takes is configured below anything a program can observe.

The generic build hadn't avoided LSE either. Rust's `aarch64-unknown-linux-gnu` target uses calls to small helpers for atomics, a mechanism known as outline atomics, so that one binary can use LSE where the CPU has it and still run on cores that lack it. Each helper checks a flag, `__aarch64_have_lse_atomics`, which is set at startup when the kernel reports that the CPU supports `atomics`. On the Flip, that flag is set, so the generic build pays for a function call, a flag check, and the same slow instruction.

Clearing the flag sends those helpers down the LL/SC path instead. The probe times `Arc` clone-and-drop pairs with the flag as the runtime set it, then again after zeroing it:

```rust
#[inline(never)]
fn arc_churn(a: &Arc<u64>) {
    for _ in 0..N / 2 {
        drop(black_box(a.clone()));
    }
}

let arc = Arc::new(0u64);
println!("flag=1: {:.2} ns per clone+drop", 2.0 * time(|| arc_churn(black_box(&arc))));
unsafe { std::ptr::write_volatile(&raw mut __aarch64_have_lse_atomics, 0) };
println!("flag=0: {:.2} ns per clone+drop", 2.0 * time(|| arc_churn(black_box(&arc))));
```

A pair goes from 120 ns to 43 ns. The `cortex-a55` build, with LSE emitted inline, takes 210 ns. I haven't isolated why the inline version is even slower than going through the helper.

For a browser, this is more than a microbenchmark curiosity. Every `Arc::clone` performs an atomic increment, and every drop performs an atomic decrement. Servo's style system, fonts and layout fragments are all built around `Arc`.

## Testing on real hardware

A probe can exaggerate anything. What matters is whether the difference survives in a real workload.

I built two retsurf binaries from the same source and profile. `a55` has an LSE instruction inlined at every atomic site in its Rust code, 25,669 in total. `llsc`, the configuration retsurf now ships, targets ARMv8.0 with `-C target-feature=-outline-atomics`. This is an unstable target feature that stable rustc accepts with a warning. It makes the Rust code compiled in the build use inline LL/SC loops for atomics.

The prebuilt `std` and SpiderMonkey's C++ code still use outline-atomic helpers, though, so `llsc` clears their flag before anything else runs (`src/main.rs`):

```rust
fn prefer_exclusive_atomics() {
    unsafe extern "C" {
        static mut __aarch64_have_lse_atomics: u8;
    }
    // SAFETY: single-threaded here, and both paths are valid atomics on the same memory.
    unsafe { std::ptr::write_volatile(&raw mut __aarch64_have_lse_atomics, 0) };
}
```

For the real-world test, I used Blink's `layout/chapter-reflow` perf test. It reflows a long chapter of English prose and reports runs per second. I ran six pairs per device, reversing the order on every pair. The CPU governor was pinned to `performance`, and I logged it on every run.

| device | SoC, firmware, kernel | per-core build, runs/s | `llsc`, runs/s | change |
| --- | --- | --- | --- | --- |
| Miyoo Flip | RK3566, spruce, 5.10 | 8.98 (`a55`) | 9.59 | **+6.7%** |
| Powkiddy RGB30 | RK3566, ROCKNIX, 7.2.11 | 10.41 (`a55`) | 10.95 | **+5.2%** |
| TrimUI Smart Pro S | Allwinner A523, Knulli, 5.15 | 12.89 (`a55`) | 13.68 | **+6.1%** |
| Anbernic RG35XX SP | Allwinner H700, muOS, 4.9 | 7.98 (`a53`) | 8.21 | **+3.0%** |

`llsc` won all six pairs on every device, and the ranges never overlapped. On the three A55 boards, two SoC vendors and three different kernels show the same result. That points to the slow LSE behavior being a property of the Cortex-A55 itself, or of how the vendors configure it.

The last row is the surprise. The H700's Cortex-A53 doesn't support LSE at all, so its `a53` build was already taking the LL/SC path through the helpers. `llsc` still wins there by eliminating the function call and flag check on every atomic operation.

The H700 is also the closest evidence for the one core I couldn't test: the Cortex-A35, another in-order ARMv8.0 core without LSE.

Every per-core build I could test lost on its own core.

## The slowest build wins

LSE solves a server's problem: many cores competing over one cache line, where retry loops can starve. On a handheld's A55, the same instruction costs seven times as much as the loop it replaced, and every `Arc` in the browser paid for it.

If you ship Rust on a Cortex-A55, your atomics may cost the same 100 nanoseconds. The `aarch64-unknown-linux-gnu` target uses outline atomics, and those helpers select LSE as soon as the kernel reports `atomics`. Timing `Arc` clone-and-drop with `__aarch64_have_lse_atomics` set and then cleared is a quick way to check. I haven't measured Android phones, whose little cores are often Cortex-A55s.

The per-core builds rested on one idea: ARMv8 is a family, not a processor, so several binaries are safer than one universal build. The premise still holds: a binary built for ARMv8.2 crashes with SIGILL on an A35.

But the conclusion was based on an assumption I hadn't measured. The plain ARMv8.0 build, which I considered the slowest variant, is now the only one retsurf ships. Once it ignores the atomics the CPU advertises, it's also the fastest on every board I tested.

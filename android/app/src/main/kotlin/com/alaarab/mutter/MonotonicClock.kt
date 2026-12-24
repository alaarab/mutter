package com.alaarab.mutter

/** Milliseconds for measuring time passed. The wall clock jumps when the phone corrects its time. */
internal fun monotonicMillis(): Long = System.nanoTime() / 1_000_000

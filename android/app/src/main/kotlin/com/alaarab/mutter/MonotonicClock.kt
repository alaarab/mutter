package com.alaarab.mutter

/** For measuring time passed: the wall clock jumps when the phone corrects its time. */
internal fun monotonicMillis(): Long = System.nanoTime() / 1_000_000

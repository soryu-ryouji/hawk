package com.ryouji.hawk.util

import org.junit.Assert.assertEquals
import org.junit.Test

class FormatTest {
    @Test
    fun `duration formats minutes and hours`() {
        assertEquals("0:00", Format.duration(0))
        assertEquals("1:05", Format.duration(65_000))
        assertEquals("1:01:01", Format.duration(3_661_000))
    }

    @Test
    fun `duration clamps negative values`() {
        assertEquals("0:00", Format.duration(-1))
    }
}

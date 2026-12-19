package com.ryouji.hawk.ui.library

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoGestureTest {
    @Test
    fun `horizontal movement beyond slop belongs to pager`() {
        assertTrue(isPagerDrag(deltaX = 80f, deltaY = 20f, touchSlop = 24))
        assertTrue(isPagerDrag(deltaX = -80f, deltaY = 20f, touchSlop = 24))
    }

    @Test
    fun `tap small movement and vertical drag stay in player`() {
        assertFalse(isPagerDrag(deltaX = 12f, deltaY = 2f, touchSlop = 24))
        assertFalse(isPagerDrag(deltaX = 40f, deltaY = 80f, touchSlop = 24))
    }
}

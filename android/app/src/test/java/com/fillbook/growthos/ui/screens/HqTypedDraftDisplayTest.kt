package com.fillbook.growthos.ui.screens

import com.fillbook.growthos.data.ApprovalAsset
import com.fillbook.growthos.data.AssetStage
import com.fillbook.growthos.ui.components.assetTypeDisplayName
import org.junit.Assert.assertEquals
import org.junit.Test

/** Typed HQ drafts have readable names and are not offered as a post to one platform. */
class HqTypedDraftDisplayTest {
    private fun asset(type: String, platform: String) = ApprovalAsset(
        id = "a", campaignTitle = "HQ article hq-4", platform = platform, assetType = type, previewText = "t",
        stage = AssetStage.READY_FOR_OWNER, isAutoDraft = false, costUsd = null, generatedAt = null, reviewPassCount = 0, reviewFailCount = 0,
        trackingQuery = "",
    )

    @Test
    fun typedHqDraftsHaveReadableNames() {
        assertEquals("HQ video package", assetTypeDisplayName("hq_video_package"))
        assertEquals("HQ content calendar", assetTypeDisplayName("hq_content_calendar"))
        assertEquals("HQ article", assetTypeDisplayName("hq_article"))
        assertEquals("Video script", assetTypeDisplayName("video_script"))
    }

    @Test
    fun onlyAPlatformPostSaysPostTo() {
        assertEquals("Share draft", shareChooserTitle(asset("hq_content_calendar", "planning")))
        assertEquals("Post to X", shareChooserTitle(asset("x_feed_post", "x")))
    }
}

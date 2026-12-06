package com.fillbook.growthos.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.fillbook.growthos.data.ApprovalAsset
import com.fillbook.growthos.data.GrowthOsRepository
import com.fillbook.growthos.data.VideoRenderOutcome
import com.fillbook.growthos.data.authErrorMessage
import com.fillbook.growthos.ui.components.CopyButton
import com.fillbook.growthos.ui.components.ExpandableText
import com.fillbook.growthos.ui.components.GhostButton
import com.fillbook.growthos.ui.adaptive.DetailPlaceholder
import com.fillbook.growthos.ui.adaptive.LocalWindowLayout
import com.fillbook.growthos.ui.adaptive.RowTitleSubtitle
import com.fillbook.growthos.ui.adaptive.SelectableRow
import com.fillbook.growthos.ui.adaptive.TwoPane
import com.fillbook.growthos.ui.adaptive.resolveSelection
import com.fillbook.growthos.ui.components.GrowthCard
import com.fillbook.growthos.ui.components.IconPill
import com.fillbook.growthos.ui.components.InsetRow
import com.fillbook.growthos.ui.components.Pill
import com.fillbook.growthos.ui.components.PolishedEmptyState
import com.fillbook.growthos.ui.components.PrimaryButton
import com.fillbook.growthos.ui.components.ScoreBadge
import com.fillbook.growthos.ui.components.ScreenHeader
import com.fillbook.growthos.ui.components.SearchField
import com.fillbook.growthos.ui.components.SecondaryButton
import com.fillbook.growthos.ui.components.SkeletonListLoading
import com.fillbook.growthos.ui.components.StatusTone
import com.fillbook.growthos.ui.components.assetTypeDisplayName
import com.fillbook.growthos.ui.components.assetTypeIcon
import com.fillbook.growthos.ui.components.platformDisplayName
import com.fillbook.growthos.ui.components.platformIcon
import com.fillbook.growthos.ui.components.relativeTime
import com.fillbook.growthos.ui.components.reviewSummaryLabel
import com.fillbook.growthos.ui.components.statusToneColor
import com.fillbook.growthos.ui.theme.Warning
import com.fillbook.growthos.ui.theme.Accent
import com.fillbook.growthos.ui.theme.Danger
import com.fillbook.growthos.ui.theme.KpiNumberStyleSmall
import com.fillbook.growthos.ui.theme.Success
import com.fillbook.growthos.ui.theme.TextPrimary
import com.fillbook.growthos.ui.theme.TextSecondary
import com.fillbook.growthos.ui.theme.TextTertiary
import kotlinx.coroutines.launch

/**
 * A decision screen, not a report: the review score is the first thing
 * you see on every card, the two decisions (approve/reject) sit at the
 * bottom where a thumb already is, and everything else (auto-draft
 * badge, cost, timestamp) is secondary metadata below the content. This
 * screen must never contain a button labeled "Publish", "Post", "Send",
 * or similar -- every action either stays internal (Approve, Reject) or
 * copies the draft and hands it to whatever app the owner picks to
 * finish and press post themselves (see docs/EXTERNAL_WRITE_FIREWALL.md).
 * Approve/Reject only change what this app displays (campaigns.status
 * server-side) -- neither one ever contacts X, YouTube, or any other
 * external platform.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ApprovalsScreen(repo: GrowthOsRepository) {
    var assets by remember { mutableStateOf<List<ApprovalAsset>>(emptyList()) }
    var backlog by remember { mutableStateOf<com.fillbook.growthos.data.ApprovalsBacklog?>(null) }
    var unposted by remember { mutableStateOf<List<com.fillbook.growthos.data.ApprovedUnposted>>(emptyList()) }
    var unpostedOpen by rememberSaveable { mutableStateOf(false) }
    var pendingPosted by remember { mutableStateOf<com.fillbook.growthos.data.ApprovedUnposted?>(null) }
    var postedUrl by remember { mutableStateOf("") }
    // P2 2026-11-15: the draft being edited and its text; and the confirm for rejecting every draft waiting 7+ days.
    var editingId by remember { mutableStateOf<String?>(null) }
    var editText by remember { mutableStateOf("") }
    var confirmRejectStale by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var pendingReject by remember { mutableStateOf<ApprovalAsset?>(null) }
    var rejectReason by remember { mutableStateOf<String?>(null) }
    var pendingRenderConfirm by remember { mutableStateOf<ApprovalAsset?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    // Wide layout only: the draft shown in the detail pane. Saveable so it survives a fold/unfold.
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    val twoPane = LocalWindowLayout.current.twoPane
    // Guards against a fast double-tap firing decideApproval twice for the
    // same asset before the first call's refresh() completes -- every other
    // screen with an in-flight mutating action (Inbound, Prospecting,
    // Notifications, Partnerships) already disables its action buttons this
    // same way; this screen had been the one exception, including for the
    // video-render-triggering approve path specifically.
    // One entry per draft with a decision in flight (P0 2026-11-15: a single slot let a second decision re-enable the first card).
    val busyIds = remember { mutableStateListOf<String>() }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val snackbarHostState = remember { SnackbarHostState() }

    suspend fun refresh() {
        try {
            val overview = repo.getApprovalsOverview()
            assets = overview.assets
            backlog = overview.backlog
            // Best effort: the approved-not-posted list never blocks the drafts themselves from loading.
            unposted = runCatching { repo.getApprovedUnposted() }.getOrDefault(unposted)
            errorMessage = null
            // A failed tap's message used to stay up through every refresh; a fresh list is a fresh start.
            actionError = null
        } catch (e: Exception) {
            errorMessage = authErrorMessage(e) ?: "Couldn't load approvals. Check your connection and try again."
        }
        loaded = true
    }

    LaunchedEffect(Unit) { refresh() }

    val filtered = remember(assets, query) {
        if (query.isBlank()) assets
        else assets.filter { it.campaignTitle.contains(query, ignoreCase = true) || it.previewText.contains(query, ignoreCase = true) }
    }

    fun decide(asset: ApprovalAsset, approve: Boolean, reason: String? = null) {
        // Marked busy before the coroutine starts, so two taps in one frame cannot both get through.
        if (asset.id in busyIds) return
        busyIds.add(asset.id)
        scope.launch {
            try {
                val renderOutcome = repo.decideApproval(asset.id, approve, reason)
                actionError = null
                refresh()
                snackbarHostState.showSnackbar(
                    message = approvalSnackbarMessage(approve, renderOutcome),
                    // A refused render needs reading, not a two-second flash.
                    duration = if (renderOutcome != null && !renderOutcome.queued) SnackbarDuration.Long else SnackbarDuration.Short,
                )
            } catch (e: Exception) {
                // The server's own reason (already approved, already rejected, no longer exists) instead of blaming the connection.
                actionError = (e as? com.fillbook.growthos.data.NetworkException)
                    ?.let { com.fillbook.growthos.data.extractServerActionErrorMessage(it.httpCode, it.message, setOf(404, 409, 500)) }
                    ?: authErrorMessage(e)
                    ?: "Couldn't record that decision. Check your connection and try again."
                refresh()
            } finally {
                busyIds.remove(asset.id)
            }
        }
    }

    /**
     * Universal, platform-agnostic handoff: copies the draft to the
     * clipboard and opens Android's own share sheet so the owner can pick
     * literally any installed app -- X, YouTube Studio, TikTok, a blog
     * CMS, or anything else -- instead of this app trying to maintain a
     * pre-fill URL scheme per platform (which only ever worked for X).
     * Paste is still the owner's action; nothing here ever posts on its
     * own.
     */
    fun copyAndShare(asset: ApprovalAsset) {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("Draft", asset.previewText))
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, asset.previewText)
        }
        context.startActivity(Intent.createChooser(shareIntent, shareChooserTitle(asset)))
        scope.launch { snackbarHostState.showSnackbar("Copied to clipboard") }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        Column(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            ScreenHeader(
                "Approvals",
                "You always press publish — this app only ever hands off a draft.",
                kicker = if (loaded && assets.isNotEmpty()) "${assets.size} waiting on you" else null,
                dense = true,
            )

            (errorMessage ?: actionError)?.let { message ->
                Row(modifier = Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(message, style = MaterialTheme.typography.bodyMedium, color = Danger, modifier = Modifier.weight(1f))
                    if (errorMessage != null) {
                        TextButton(onClick = { scope.launch { refresh() } }) { Text("Retry") }
                    }
                }
            }

            if (!loaded) {
                SkeletonListLoading()
            } else if (errorMessage == null && assets.isEmpty()) {
                // Same nested-scroll fix as Prospecting/Inbound/VideoStatus
                // (2026-09-07): PullToRefreshBox only detects the pull gesture
                // through a scrollable descendant's nested-scroll connection --
                // a bare PolishedEmptyState never dispatched drag deltas to it.
                PullToRefreshBox(
                    isRefreshing = refreshing,
                    onRefresh = { scope.launch { refreshing = true; refresh(); refreshing = false } },
                    modifier = Modifier.fillMaxSize(),
                ) {
                    LazyColumn(modifier = Modifier.fillMaxSize()) {
                        item {
                            PolishedEmptyState(
                                icon = Icons.Filled.CheckCircle,
                                headline = "Nothing waiting on you",
                                subtitle = "Drafts land here after AI review: from HQ, the daily auto-draft, videos and the Campaign Factory.",
                            )
                        }
                        unpostedSection(unposted, unpostedOpen, { unpostedOpen = !unpostedOpen }) { pendingPosted = it }
                    }
                }
            } else {
                val validSelectedId = resolveSelection(selectedId, filtered.map { it.id })
                val selectedAsset = filtered.firstOrNull { it.id == validSelectedId }

                @Composable
                fun cardFor(asset: ApprovalAsset) {
                    ApprovalCard(
                        asset = asset,
                        busy = asset.id in busyIds,
                        onApprove = {
                            // Approving a video_script asset triggers a REAL server-side
                            // render (see enqueue_video_render in approvals.ts) -- unlike
                            // every other asset type, this isn't reversible from here once
                            // it starts, so it gets its own explicit confirmation instead
                            // of firing immediately like a plain text-post approval does.
                            if (asset.assetType == "video_script") pendingRenderConfirm = asset
                            else decide(asset, approve = true)
                        },
                        onReject = { pendingReject = asset },
                        onCopyAndShare = { copyAndShare(asset) },
                        editing = editingId == asset.id,
                        editText = editText,
                        onEditTextChange = { editText = it },
                        onStartEdit = { editingId = asset.id; editText = asset.previewText },
                        onCancelEdit = { editingId = null },
                        onSaveEdit = {
                            val text = editText
                            if (asset.id !in busyIds) {
                                busyIds.add(asset.id)
                                scope.launch {
                                    try {
                                        repo.editApproval(asset.id, text)
                                        editingId = null
                                        refresh()
                                        snackbarHostState.showSnackbar("Edit saved as a new version.")
                                    } catch (e: Exception) {
                                        actionError = (e as? com.fillbook.growthos.data.NetworkException)
                                            ?.let { com.fillbook.growthos.data.extractServerActionErrorMessage(it.httpCode, it.message, setOf(400, 404, 409, 422, 500)) }
                                            ?: "Couldn't save the edit. Check your connection and try again."
                                    } finally {
                                        busyIds.remove(asset.id)
                                    }
                                }
                            }
                        },
                    )
                }

                @Composable
                fun listPane() {
                    Column(modifier = Modifier.fillMaxSize()) {
                        SearchField(query, { query = it }, "Search drafts", modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp))
                        PullToRefreshBox(
                            isRefreshing = refreshing,
                            onRefresh = { scope.launch { refreshing = true; refresh(); refreshing = false } },
                            modifier = Modifier.fillMaxSize(),
                        ) {
                            LazyColumn(
                                contentPadding = PaddingValues(horizontal = 20.dp, vertical = 4.dp),
                                verticalArrangement = Arrangement.spacedBy(if (twoPane) 8.dp else 12.dp),
                            ) {
                                // "No matches" state for a search that returns zero
                                // results (2026-09-07 release audit finding) --
                                // previously this silently rendered an empty list
                                // with no indication the search itself was the reason.
                                // P1 2026-11-15: say plainly when waiting drafts stop the daily auto-draft (the cap itself is unchanged).
                                backlog?.takeIf { it.blocksAutoDraft }?.let { b ->
                                    item(key = "backlog-note") {
                                        Text(
                                            backlogNote(b),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = Warning,
                                        )
                                    }
                                }
                                val staleCount = assets.count { it.stale }
                                if (staleCount > 0) {
                                    item(key = "stale-row") {
                                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                                            Text(
                                                "$staleCount draft${if (staleCount == 1) " has" else "s have"} waited 7 days or more.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = TextTertiary,
                                                modifier = Modifier.weight(1f),
                                            )
                                            TextButton(onClick = { confirmRejectStale = true }) { Text("Reject old drafts") }
                                        }
                                    }
                                }
                                if (filtered.isEmpty()) {
                                    item {
                                        PolishedEmptyState(
                                            icon = Icons.Filled.CheckCircle,
                                            headline = "No matches",
                                            subtitle = "No drafts match \"$query\".",
                                        )
                                    }
                                }
                                items(filtered, key = { it.id }) { asset ->
                                    if (twoPane) {
                                        val total = asset.reviewPassCount + asset.reviewFailCount
                                        SelectableRow(selected = asset.id == validSelectedId, onClick = { selectedId = asset.id }) {
                                            RowTitleSubtitle(
                                                title = approvalHeading(asset),
                                                subtitle = asset.previewText,
                                                trailing = if (total > 0) "${(asset.reviewPassCount * 100) / total}" else null,
                                            )
                                            Spacer(Modifier.height(4.dp))
                                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                                Pill(platformDisplayName(asset.platform), TextSecondary)
                                                Pill(assetTypeDisplayName(asset.assetType), TextSecondary)
                                                if (asset.reviewFailCount > 0) Pill("FLAGGED", Warning)
                                            }
                                        }
                                    } else {
                                        cardFor(asset)
                                    }
                                }
                                unpostedSection(unposted, unpostedOpen, { unpostedOpen = !unpostedOpen }) { pendingPosted = it }
                            }
                        }
                    }
                }

                if (twoPane) {
                    TwoPane(
                        list = { listPane() },
                        detail = {
                            if (selectedAsset != null) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .verticalScroll(rememberScrollState())
                                        .padding(horizontal = 20.dp, vertical = 4.dp),
                                ) { cardFor(selectedAsset) }
                            } else {
                                DetailPlaceholder(
                                    title = "Pick a draft",
                                    hint = "Its full text, review result and Approve / Reject show here.",
                                )
                            }
                        },
                    )
                } else {
                    listPane()
                }
            }
        }
        SnackbarHost(hostState = snackbarHostState, modifier = Modifier.align(Alignment.BottomCenter))
    }

    if (confirmRejectStale) {
        val stale = assets.filter { it.stale }
        AlertDialog(
            onDismissRequest = { confirmRejectStale = false },
            title = { Text("Reject ${stale.size} old draft${if (stale.size == 1) "" else "s"}?") },
            text = { Text("Every draft that has waited 7 days or more will be rejected with the reason \"Too old\". Nothing is deleted, and nothing else changes.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmRejectStale = false
                    stale.forEach { decide(it, approve = false, reason = "Too old") }
                }) { Text("Reject ${stale.size}") }
            },
            dismissButton = { TextButton(onClick = { confirmRejectStale = false }) { Text("Cancel") } },
        )
    }

    pendingPosted?.let { item ->
        AlertDialog(
            onDismissRequest = { pendingPosted = null; postedUrl = "" },
            title = { Text("Did you post this?") },
            text = {
                Column {
                    Text("\"${item.title}\" will be recorded as posted on ${platformDisplayName(item.platform)}. Only confirm if it is really live.")
                    Spacer(Modifier.height(8.dp))
                    androidx.compose.material3.OutlinedTextField(
                        value = postedUrl,
                        onValueChange = { postedUrl = it },
                        label = { Text("Post link (optional)") },
                        singleLine = true,
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    val url = postedUrl
                    pendingPosted = null
                    postedUrl = ""
                    scope.launch {
                        try {
                            repo.markApprovalPosted(item.id, url)
                            refresh()
                            snackbarHostState.showSnackbar("Recorded as posted.")
                        } catch (e: Exception) {
                            actionError = (e as? com.fillbook.growthos.data.NetworkException)
                                ?.let { com.fillbook.growthos.data.extractServerActionErrorMessage(it.httpCode, it.message, setOf(404, 409, 422, 500)) }
                                ?: "Couldn't record that. Check your connection and try again."
                        }
                    }
                }) { Text("Yes, it's posted") }
            },
            dismissButton = {
                TextButton(onClick = { pendingPosted = null; postedUrl = "" }) { Text("Not yet") }
            },
        )
    }

    pendingReject?.let { asset ->
        AlertDialog(
            onDismissRequest = { pendingReject = null; rejectReason = null },
            title = { Text("Reject this draft?") },
            text = {
                Column {
                    Text("\"${asset.campaignTitle}\" will be retired. This can't be undone from here.")
                    Spacer(Modifier.height(8.dp))
                    Text("Why? (optional)", style = MaterialTheme.typography.labelMedium, color = TextTertiary)
                    REJECT_REASONS.forEach { option ->
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            RadioButton(selected = rejectReason == option, onClick = { rejectReason = if (rejectReason == option) null else option })
                            Text(option, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { decide(asset, approve = false, reason = rejectReason); pendingReject = null; rejectReason = null }) { Text("Reject") }
            },
            dismissButton = {
                // The chosen reason is cleared on cancel too, so it never carries into the next draft's dialog.
                TextButton(onClick = { pendingReject = null; rejectReason = null }) { Text("Cancel") }
            },
        )
    }

    pendingRenderConfirm?.let { asset ->
        AlertDialog(
            onDismissRequest = { pendingRenderConfirm = null },
            title = { Text("Render this video?") },
            text = {
                Text(
                    "\"${asset.campaignTitle}\" will queue on the render server now, unless today's render limit (3, " +
                        "which leaves room to retry a failed render) is already used (then it waits and renders automatically after the midnight reset). " +
                        "Once it renders you'll get a notification and can download it from Video Status. " +
                        "This never posts anywhere on its own; you still choose to share it yourself.",
                )
            },
            confirmButton = {
                TextButton(onClick = { decide(asset, approve = true); pendingRenderConfirm = null }) { Text("Render video") }
            },
            dismissButton = {
                TextButton(onClick = { pendingRenderConfirm = null }) { Text("Cancel") }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ApprovalCard(
    asset: ApprovalAsset,
    busy: Boolean,
    onApprove: () -> Unit,
    onReject: () -> Unit,
    onCopyAndShare: () -> Unit,
    editing: Boolean = false,
    editText: String = "",
    onEditTextChange: (String) -> Unit = {},
    onStartEdit: () -> Unit = {},
    onCancelEdit: () -> Unit = {},
    onSaveEdit: () -> Unit = {},
) {
    val total = asset.reviewPassCount + asset.reviewFailCount
    val flagged = asset.reviewFailCount > 0
    GrowthCard(accentBar = if (total > 0) (if (flagged) Warning else Success) else null) {
        Row(verticalAlignment = Alignment.Top) {
            if (total > 0) {
                ScoreBadge(
                    score = (asset.reviewPassCount * 100) / total,
                    colorOverride = if (flagged) Warning else null,
                    semanticLabel = "Review score ${(asset.reviewPassCount * 100) / total}, ${if (flagged) "flagged" else "passed review"}",
                )
                Spacer(Modifier.width(12.dp))
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(approvalHeading(asset), style = MaterialTheme.typography.titleLarge, maxLines = 3, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                Spacer(Modifier.height(6.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    IconPill(platformDisplayName(asset.platform), platformIcon(asset.platform), TextSecondary)
                    IconPill(assetTypeDisplayName(asset.assetType), assetTypeIcon(asset.assetType), TextSecondary)
                    if (asset.isAutoDraft) Pill("AUTO-DRAFT", statusToneColor(StatusTone.NEW))
                    if (asset.stale) Pill("WAITING 7+ DAYS", Warning)
                    if (asset.ownerEdited) Pill("YOUR EDIT", Accent)
                }
                approvalSourceLine(asset)?.let { line ->
                    Spacer(Modifier.height(4.dp))
                    Text(line, style = MaterialTheme.typography.labelMedium, color = TextTertiary)
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        if (editing) {
            androidx.compose.material3.OutlinedTextField(
                value = editText,
                onValueChange = onEditTextChange,
                modifier = Modifier.fillMaxWidth(),
                textStyle = MaterialTheme.typography.bodyMedium,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = onSaveEdit, enabled = !busy && editText.isNotBlank()) { Text("Save edit") }
                TextButton(onClick = onCancelEdit, enabled = !busy) { Text("Cancel") }
            }
        } else {
            ExpandableText(asset.previewText, style = MaterialTheme.typography.bodyMedium, color = TextPrimary, collapsedMaxLines = 4)
            // P2 2026-11-15: fix a draft before approving it; saved as a new version, never in place.
            TextButton(onClick = onStartEdit, enabled = !busy) { Text("Edit") }
        }
        if (asset.similarToOthers > 0) {
            Spacer(Modifier.height(6.dp))
            Text(
                "Says nearly the same as ${asset.similarToOthers} other waiting draft${if (asset.similarToOthers == 1) "" else "s"}. Approve one at most.",
                style = MaterialTheme.typography.bodySmall,
                color = Warning,
            )
        }
        asset.hqNote?.let { note ->
            Spacer(Modifier.height(8.dp))
            InsetRow {
                Column {
                    Text("From the HQ agents (information only)", style = MaterialTheme.typography.labelMedium, color = TextTertiary)
                    val revisions = if (note.revisionCount == 1) "1 revision" else "${note.revisionCount} revisions"
                    Text("HQ check: ${note.verdict}, $revisions", style = MaterialTheme.typography.bodySmall, color = TextSecondary)
                    if (note.deskReason.isNotBlank()) Text(note.deskReason, style = MaterialTheme.typography.bodySmall, color = TextSecondary)
                    note.imageBrief?.let { Text("Picture idea: $it", style = MaterialTheme.typography.bodySmall, color = TextSecondary) }
                }
            }
        }
        asset.imageCard?.let { XPostImageCardSection(it, asset.id) }
        Spacer(Modifier.height(10.dp))
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            if (total > 0) {
                Text(reviewSummaryLabel(asset.reviewPassCount, total), style = MaterialTheme.typography.labelMedium, color = if (flagged) Warning else TextTertiary)
            } else {
                Spacer(Modifier.width(1.dp))
            }
            relativeTime(asset.generatedAt)?.let { time ->
                Text(time, style = MaterialTheme.typography.labelMedium, color = TextTertiary)
            }
        }
        if (flagged) {
            Spacer(Modifier.height(8.dp))
            InsetRow {
                Text(
                    "Flagged by review — read it closely before you send it.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Warning,
                )
            }
        }
        if (asset.trackingQuery.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            InsetRow {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Tracking tag", style = MaterialTheme.typography.labelMedium, color = TextTertiary)
                        Text(
                            "Append to any fillbookhq.com link: ?${asset.trackingQuery}",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary,
                            maxLines = 1,
                            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        )
                    }
                    CopyButton(text = "?${asset.trackingQuery}", label = "Tag")
                }
            }
        }
        // P0 2026-11-15: a writer's note in the text would be posted as-is, so Approve and Copy wait until the draft is fixed or rejected.
        asset.draftingNote?.let { note ->
            Spacer(Modifier.height(10.dp))
            Text(
                "Not ready to post: the text contains $note. Reject it, or fix it before posting.",
                style = MaterialTheme.typography.bodyMedium,
                color = Danger,
            )
        }
        val held = asset.draftingNote != null
        Spacer(Modifier.height(14.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            PrimaryButton(text = "Approve", onClick = onApprove, enabled = !busy && !held, busy = busy, modifier = Modifier.weight(1f))
            SecondaryButton(text = "Reject", onClick = onReject, enabled = !busy, contentColor = Danger)
        }
        Spacer(Modifier.height(2.dp))
        GhostButton(text = "Copy & Share", onClick = onCopyAndShare, enabled = !busy && !held, modifier = Modifier.fillMaxWidth())
    }
}

/**
 * The confirmation shown after a decision. For an approved video it says what the server actually did about
 * rendering, because a render can be refused (daily or monthly limit) while the approval itself still
 * succeeds -- and before this the app said only "Approved", so a refused render looked like nothing happened.
 */
internal fun approvalSnackbarMessage(approve: Boolean, outcome: VideoRenderOutcome?): String {
    if (!approve) return "Rejected"
    if (outcome == null) return "Approved"
    if (outcome.alreadyExisted) return "Approved. This video is already rendering."
    if (outcome.queued) return "Approved. Video queued for rendering. Check Video Status in a minute or two."
    val reason = outcome.reason.orEmpty()
    return when {
        reason.startsWith("daily_render_cap_reached") ->
            "Approved, but not rendering yet: today's video limit is used. It will render automatically at the first check after midnight (usually late morning)."
        reason.startsWith("monthly_render_cap_reached") ->
            "Approved, but not rendering: this month's video limit is used."
        reason.isNotBlank() -> "Approved, but the video was not queued: $reason"
        else -> "Approved, but the video was not queued."
    }
}


/** A typed HQ draft (video package, calendar, article) is not a post for one platform, so its share sheet does not say "Post to". */
internal fun shareChooserTitle(asset: ApprovalAsset): String =
    if (asset.assetType.startsWith("hq_")) "Share draft" else "Post to ${platformDisplayName(asset.platform)}"

/** The quick reasons offered when rejecting a draft; saved with the rejection (migration 0048). */
internal val REJECT_REASONS = listOf("Wrong figure or claim", "Wrong tone", "Weak topic", "Too similar to another video")

/** "Day 5 · 5 contracts against a plan of 3" for a motion concept draft; the campaign title for anything else. */
internal fun approvalHeading(asset: ApprovalAsset): String {
    val concept = asset.conceptTitle ?: return asset.displayTitle ?: asset.campaignTitle
    return if (asset.conceptDay != null) "Day ${asset.conceptDay} · $concept" else concept
}

/** "From HQ · waiting 2d" -- where a draft came from and how long it has waited. P1 2026-11-15. Pure, unit-tested. */
internal fun approvalSourceLine(asset: ApprovalAsset): String? {
    val source = when (asset.source) {
        "hq" -> "From HQ"
        "auto" -> "Daily auto-draft"
        "video" -> "Video script"
        "manual" -> "Campaign Factory"
        else -> null
    }
    val age = relativeTime(asset.waitingSince)?.let { "waiting since $it" }
    return listOfNotNull(source, age).joinToString(" · ").ifBlank { null }
}

internal fun backlogNote(b: com.fillbook.growthos.data.ApprovalsBacklog): String =
    "${b.waiting} drafts are waiting, so the daily auto-draft is paused until fewer than ${b.cap} are waiting. Approve or reject to let it run."

/** "Approved, not posted": approved text drafts the owner has not confirmed posting. Collapsed by default. */
private fun androidx.compose.foundation.lazy.LazyListScope.unpostedSection(
    items: List<com.fillbook.growthos.data.ApprovedUnposted>,
    open: Boolean,
    onToggle: () -> Unit,
    onMarkPosted: (com.fillbook.growthos.data.ApprovedUnposted) -> Unit,
) {
    if (items.isEmpty()) return
    item(key = "unposted-header") {
        Row(
            modifier = Modifier.fillMaxWidth().clickable(onClick = onToggle).padding(vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Approved, not posted (${items.size})", style = MaterialTheme.typography.titleMedium, color = TextSecondary, modifier = Modifier.weight(1f))
            Text(if (open) "Hide" else "Show", style = MaterialTheme.typography.labelLarge, color = Accent)
        }
    }
    if (open) {
        items(items, key = { "unposted-${it.id}" }) { item ->
            Column(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                Text(item.title, style = MaterialTheme.typography.bodyMedium, color = TextPrimary, maxLines = 2)
                relativeTime(item.approvedAt)?.let { Text("Approved $it", style = MaterialTheme.typography.labelMedium, color = TextTertiary) }
                TextButton(onClick = { onMarkPosted(item) }) { Text("Mark posted") }
            }
        }
    }
}

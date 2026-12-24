package com.alaarab.mutter.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.alaarab.mutter.data.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

@Composable
fun ServerLatency(server: Server) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val probe by
        produceState<Probe?>(null, server.host, server.port, lifecycle) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (isActive) {
                    value = Discovery.probe(server)
                    delay(30000)
                }
            }
        }
    Hint(probe?.let { "${it.users}/${it.capacity} · ${it.ping} ms" } ?: "")
}

@Composable
fun DirectoryScreen(select: (Server) -> Unit) {
    val context = LocalContext.current
    val activity = LocalActivity.current
    var tab by rememberSaveable { mutableStateOf("public") }
    var query by rememberSaveable { mutableStateOf("") }
    var directory by remember { mutableStateOf<List<Server>>(emptyList()) }
    var local by remember { mutableStateOf<List<Server>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    fun canDiscover() = Build.VERSION.SDK_INT < 37 ||
        context.checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED
    var localAccess by remember { mutableStateOf(canDiscover()) }
    val localPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        localAccess = it
        // Android stops showing its prompt after the second refusal.
        if (
            !it &&
                Build.VERSION.SDK_INT >= 37 &&
                activity?.shouldShowRequestPermissionRationale(
                    Manifest.permission.ACCESS_LOCAL_NETWORK
                ) == false
        )
            Toast.makeText(
                    context,
                    "Allow nearby devices for Mutter in Android settings to find local servers.",
                    Toast.LENGTH_LONG,
                )
                .show()
    }
    LifecycleResumeEffect(Unit) {
        localAccess = canDiscover()
        onPauseOrDispose { }
    }
    LaunchedEffect(retry) {
        loading = true
        failed = false
        try {
            directory = Discovery.directory()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failed = true
        }
        loading = false
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(tab, localAccess, lifecycle) {
        if (tab != "local" || !localAccess) return@LaunchedEffect
        try {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                Discovery.local(context).collect { server ->
                    local = local.filterNot { it.id == server.id } + server
                }
            }
        } catch (_: SecurityException) {
            localAccess = false
        }
    }
    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            ChoiceRow(listOf("public" to "Public directory", "local" to "Local network"), tab) {
                tab = it
            }
        }
        item {
            OutlinedTextField(
                query,
                { query = it },
                Modifier.fillMaxWidth(),
                placeholder = { Text("Search servers") },
                leadingIcon = { Icon(Icons.Rounded.Search, null) },
                singleLine = true,
            )
        }
        if (tab == "public" && loading) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if (tab == "public" && failed)
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    IconWell(Icons.Rounded.CloudOff, LocalPalette.current.muted)
                    Text(
                        "Couldn’t load the directory",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Hint("Check your connection and try again.")
                    TextButton({ retry++ }) { Text("Try again") }
                }
            }
        if (tab == "local" && !localAccess)
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    Text("Find nearby servers", style = MaterialTheme.typography.titleMedium)
                    Hint("Allow nearby devices access to find and connect to Mumble servers on this network.")
                    Button({
                        if (Build.VERSION.SDK_INT >= 37) localPermission.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
                    }) { Text("Allow local network") }
                }
            }
        if (tab == "local" && localAccess && local.isEmpty())
            item {
                EmptyState(
                    Icons.Rounded.Wifi,
                    "Listening nearby",
                    "Looking for Mumble servers on this network…",
                )
            }
        val filtered =
            (if (tab == "public") directory else if (localAccess) local else emptyList()).filter {
                "${it.name} ${it.host}".contains(query, true)
            }
        if (query.isNotBlank() && filtered.isEmpty() && !(tab == "public" && loading))
            item {
                EmptyState(
                    Icons.Rounded.SearchOff,
                    "No servers found",
                    "Try another name or address.",
                )
            }
        items(
            filtered,
            key = { it.id },
        ) { server ->
            AppCard(Modifier.fillMaxWidth(), { select(server) }) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    IconWell(if (tab == "local") Icons.Rounded.Wifi else Icons.Rounded.Public)
                    Column(Modifier.weight(1f)) {
                        Text(server.name, style = MaterialTheme.typography.titleMedium)
                        Hint("${server.host}:${server.port}")
                    }
                    Icon(
                        Icons.Rounded.ChevronRight,
                        null,
                        tint = LocalPalette.current.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

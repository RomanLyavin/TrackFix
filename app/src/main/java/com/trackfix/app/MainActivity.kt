package com.trackfix.app

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.SharedPreferences
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.provider.Settings
import android.text.Editable
import android.text.SpannableString
import android.text.Spanned
import android.text.TextWatcher
import android.text.format.Formatter
import android.text.method.LinkMovementMethod
import android.text.style.ImageSpan
import android.util.Log
import android.view.View
import android.widget.AdapterView
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatDelegate
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.text.HtmlCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.button.MaterialButtonToggleGroup
import com.google.android.material.card.MaterialCardView
import com.google.android.material.checkbox.MaterialCheckBox
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.slider.Slider
import com.trackfix.app.core.FixEngine
import com.trackfix.app.core.FixSettings
import com.trackfix.app.core.FixWarning
import com.trackfix.app.core.Geo
import com.trackfix.app.core.GpxCodec
import com.trackfix.app.core.GpxException
import com.trackfix.app.core.MergeEngine
import com.trackfix.app.core.MergeException
import com.trackfix.app.core.MergeFileInfo
import com.trackfix.app.core.MergeItem
import com.trackfix.app.core.MergeResult
import com.trackfix.app.core.ProcessResult
import com.trackfix.app.core.ReferenceInfo
import com.trackfix.app.core.TrackInfo
import com.trackfix.app.core.TrackPreview
import com.trackfix.app.core.TrackPreviewBuilder
import com.trackfix.app.core.TrackQualityReport
import com.trackfix.app.roadsnap.RoadSnapClient
import com.trackfix.app.roadsnap.RoadSnapException
import com.trackfix.app.roadsnap.RoadSnapSummary
import com.trackfix.app.bugreport.BugReportClient
import com.trackfix.app.bugreport.BugReportFile
import com.trackfix.app.bugreport.BugReportMeta
import com.trackfix.app.bugreport.BugReportValidationError
import com.trackfix.app.update.ApkVerifier
import com.trackfix.app.update.GitHubRelease
import com.trackfix.app.update.GitHubUpdate
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity() {

    private enum class Mode { FIX, MERGE, PHOTO }

    private data class OriginalSelection(
        val uri: Uri,
        val name: String,
        val info: TrackInfo,
        val preview: TrackPreview? = null
    )

    private data class ReferenceSelection(
        val uri: Uri,
        val name: String,
        val info: ReferenceInfo,
        val preview: TrackPreview? = null
    )

    private data class MergeSelection(
        val uri: Uri,
        val name: String,
        val info: MergeFileInfo,
        val preview: TrackPreview? = null
    )

    private val executor = Executors.newSingleThreadExecutor()
    private var mode = Mode.FIX
    private var originalSelection: OriginalSelection? = null
    private var referenceSelection: ReferenceSelection? = null
    private val mergeSelections = mutableListOf<MergeSelection>()
    private var lastResult: ProcessResult? = null
    private var lastMergeResult: MergeResult? = null
    private var lastRoadSnap: RoadSnapSummary? = null
    private var lastRoadSnapWarnings: List<String> = emptyList()
    private var processing = false
    private var saving = false
    private var originalLoadToken = 0
    private var referenceLoadToken = 0
    private var mergeLoadToken = 0
    private val updateExecutor = Executors.newSingleThreadExecutor()

    private val openBugReportFiles =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (!uris.isNullOrEmpty()) addBugReportUris(uris)
        }
    private val bugReportFiles = mutableListOf<BugReportFile>()
    private var bugReportFilesView: TextView? = null
    private var updateDialog: AlertDialog? = null
    private var updateBusy = false
    private var pendingUpdateApk: File? = null
    private lateinit var themePreferences: SharedPreferences
    private lateinit var roadSnapPreferences: SharedPreferences
    private var themeChoice: ThemeChoice = ThemeChoice.FOLLOW_SYSTEM
    private val roadSnapProfiles = arrayOf("auto", "pedestrian", "bicycle")
    private val progressHandler = Handler(Looper.getMainLooper())
    private var progressStartedAt = 0L
    private val progressTicker = object : Runnable {
        override fun run() {
            if (!processing) return
            updateProgressElapsed()
            progressHandler.postDelayed(this, 1000L)
        }
    }

    private val mergeTimeFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("dd.MM.yyyy HH:mm", Locale.forLanguageTag("ru-RU"))
            .withZone(ZoneId.systemDefault())

    private lateinit var scrollView: android.widget.ScrollView
    private lateinit var modeGroup: MaterialButtonToggleGroup
    private lateinit var btnModeFix: MaterialButton
    private lateinit var btnModeMerge: MaterialButton
    private lateinit var btnModePhoto: MaterialButton
    private lateinit var fixContent: View
    private lateinit var mergeContent: View
    private lateinit var photoContent: View
    private lateinit var photoShareController: PhotoShareController
    private lateinit var tvOriginalName: TextView
    private lateinit var tvOriginalInfo: TextView
    private lateinit var tvReferenceTitle: TextView
    private lateinit var tvReferenceName: TextView
    private lateinit var tvReferenceInfo: TextView
    private lateinit var btnPickOriginal: MaterialButton
    private lateinit var btnPickReference: MaterialButton
    private lateinit var btnFix: MaterialButton
    private lateinit var sliderDeviation: Slider
    private lateinit var tvDeviationValue: TextView
    private lateinit var cbFillElevation: MaterialCheckBox
    private lateinit var cbFollowReference: MaterialCheckBox
    private lateinit var cbDetectPauses: MaterialCheckBox
    private lateinit var cbRepairAutoPause: MaterialCheckBox
    private lateinit var cbRoadSnap: MaterialCheckBox
    private lateinit var roadSnapOptions: View
    private lateinit var etRoadSnapDeviation: EditText
    private lateinit var spRoadSnapProfile: Spinner
    private lateinit var tvRoadSnapPrivacy: TextView
    private lateinit var tvVersionNote: TextView
    private lateinit var mergeFileList: LinearLayout
    private lateinit var tvMergeEmpty: TextView
    private lateinit var tvMergeSummary: TextView
    private lateinit var btnAddMergeFiles: MaterialButton
    private lateinit var btnClearMergeFiles: MaterialButton
    private lateinit var btnMerge: MaterialButton
    private lateinit var progressRow: LinearLayout
    private lateinit var tvProgressText: TextView
    private lateinit var tvProgressElapsed: TextView
    private lateinit var tvProgressHint: TextView
    private lateinit var resultCard: MaterialCardView
    private lateinit var tvResultSummary: TextView
    private lateinit var tvWarning: TextView
    private lateinit var btnSave: MaterialButton
    private lateinit var btnAnother: MaterialButton
    private lateinit var btnAbout: MaterialButton
    private lateinit var btnSupport: MaterialButton
    private lateinit var cbDarkMode: MaterialCheckBox
    private lateinit var originalPreview: TrackPreviewView
    private lateinit var referencePreview: TrackPreviewView
    private lateinit var resultPreviewRow: View
    private lateinit var resultBeforePreview: TrackPreviewView
    private lateinit var resultAfterPreview: TrackPreviewView

    private val openOriginal = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            rememberReadPermission(uri)
            loadOriginal(uri)
        }
    }

    private val openReference = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            rememberReadPermission(uri)
            loadReference(uri)
        }
    }

    private val openMergeFiles =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (!uris.isNullOrEmpty()) addMergeUris(uris)
        }

    private val createDocument = registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/gpx+xml")
    ) { uri ->
        if (uri != null) saveResult(uri)
    }

    private val installPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        val apk = pendingUpdateApk ?: return@registerForActivityResult
        if (packageManager.canRequestPackageInstalls()) {
            pendingUpdateApk = null
            installApk(apk)
        } else {
            Toast.makeText(this, R.string.update_permission_needed, Toast.LENGTH_LONG).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        themePreferences = getSharedPreferences(ThemePreference.PREFS_NAME, MODE_PRIVATE)
        roadSnapPreferences = getSharedPreferences(ROAD_SNAP_PREFS, MODE_PRIVATE)
        themeChoice = ThemePreference.read(themePreferences)
        AppCompatDelegate.setDefaultNightMode(ThemePreference.delegateMode(themeChoice))
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        scrollView = findViewById(R.id.scrollView)
        modeGroup = findViewById(R.id.modeGroup)
        btnModeFix = findViewById(R.id.btnModeFix)
        btnModeMerge = findViewById(R.id.btnModeMerge)
        btnModePhoto = findViewById(R.id.btnModePhoto)
        fixContent = findViewById(R.id.fixContent)
        mergeContent = findViewById(R.id.mergeContent)
        photoContent = findViewById(R.id.photoContent)
        tvOriginalName = findViewById(R.id.tvOriginalName)
        tvOriginalInfo = findViewById(R.id.tvOriginalInfo)
        tvReferenceTitle = findViewById(R.id.tvReferenceTitle)
        tvReferenceName = findViewById(R.id.tvReferenceName)
        tvReferenceInfo = findViewById(R.id.tvReferenceInfo)
        btnPickOriginal = findViewById(R.id.btnPickOriginal)
        btnPickReference = findViewById(R.id.btnPickReference)
        btnFix = findViewById(R.id.btnFix)
        sliderDeviation = findViewById(R.id.sliderDeviation)
        tvDeviationValue = findViewById(R.id.tvDeviationValue)
        cbFillElevation = findViewById(R.id.cbFillElevation)
        cbFollowReference = findViewById(R.id.cbFollowReference)
        cbDetectPauses = findViewById(R.id.cbDetectPauses)
        cbRepairAutoPause = findViewById(R.id.cbRepairAutoPause)
        cbRoadSnap = findViewById(R.id.cbRoadSnap)
        roadSnapOptions = findViewById(R.id.roadSnapOptions)
        etRoadSnapDeviation = findViewById(R.id.etRoadSnapDeviation)
        spRoadSnapProfile = findViewById(R.id.spRoadSnapProfile)
        tvRoadSnapPrivacy = findViewById(R.id.tvRoadSnapPrivacy)
        tvRoadSnapPrivacy.text =
            HtmlCompat.fromHtml(getString(R.string.road_snap_privacy), HtmlCompat.FROM_HTML_MODE_LEGACY)
        tvRoadSnapPrivacy.movementMethod = LinkMovementMethod.getInstance()
        tvVersionNote = findViewById(R.id.tvVersionNote)
        tvVersionNote.text = getString(R.string.version_note, currentVersionName())
        mergeFileList = findViewById(R.id.mergeFileList)
        tvMergeEmpty = findViewById(R.id.tvMergeEmpty)
        tvMergeSummary = findViewById(R.id.tvMergeSummary)
        btnAddMergeFiles = findViewById(R.id.btnAddMergeFiles)
        btnClearMergeFiles = findViewById(R.id.btnClearMergeFiles)
        btnMerge = findViewById(R.id.btnMerge)
        progressRow = findViewById(R.id.progressRow)
        tvProgressText = findViewById(R.id.tvProgressText)
        tvProgressElapsed = findViewById(R.id.tvProgressElapsed)
        tvProgressHint = findViewById(R.id.tvProgressHint)
        resultCard = findViewById(R.id.resultCard)
        tvResultSummary = findViewById(R.id.tvResultSummary)
        tvWarning = findViewById(R.id.tvWarning)
        btnSave = findViewById(R.id.btnSave)
        btnAnother = findViewById(R.id.btnAnother)
        btnAbout = findViewById(R.id.btnAbout)
        btnSupport = findViewById(R.id.btnSupport)
        cbDarkMode = findViewById(R.id.cbDarkMode)
        originalPreview = findViewById(R.id.originalPreview)
        referencePreview = findViewById(R.id.referencePreview)
        resultPreviewRow = findViewById(R.id.resultPreviewRow)
        resultBeforePreview = findViewById(R.id.resultBeforePreview)
        resultAfterPreview = findViewById(R.id.resultAfterPreview)

        val systemDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        cbDarkMode.isChecked = ThemePreference.isDark(themeChoice, systemDark)
        cbDarkMode.setOnCheckedChangeListener { _, isChecked ->
            val choice = if (isChecked) ThemeChoice.DARK else ThemeChoice.LIGHT
            if (choice == themeChoice) return@setOnCheckedChangeListener
            themeChoice = choice
            ThemePreference.write(themePreferences, choice)
            AppCompatDelegate.setDefaultNightMode(ThemePreference.delegateMode(choice))
        }

        photoShareController = PhotoShareController(this, executor)
        photoShareController.bind()

        sliderDeviation.addOnChangeListener { _, value, fromUser ->
            updateDeviationLabel(value)
            if (fromUser) clearResult()
        }
        updateDeviationLabel(sliderDeviation.value)
        cbFillElevation.setOnCheckedChangeListener { _, _ -> clearResult() }
        cbFollowReference.setOnCheckedChangeListener { _, _ -> clearResult() }
        cbDetectPauses.setOnCheckedChangeListener { _, _ -> clearResult() }
        cbRepairAutoPause.setOnCheckedChangeListener { _, _ -> clearResult() }
        cbRoadSnap.setOnCheckedChangeListener { _, _ ->
            clearResult()
            updateRoadSnapUi()
            updateFileUi()
        }
        etRoadSnapDeviation.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) { clearResult() }
        })
        spRoadSnapProfile.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                clearResult()
            }
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }

        modeGroup.addOnButtonCheckedListener { _, checkedId, isChecked ->
            if (!isChecked) return@addOnButtonCheckedListener
            val newMode = when (checkedId) {
                R.id.btnModeMerge -> Mode.MERGE
                R.id.btnModePhoto -> Mode.PHOTO
                else -> Mode.FIX
            }
            if (newMode == mode) return@addOnButtonCheckedListener
            mode = newMode
            clearResult()
            updateModeUi()
            updateActionButtons()
        }

        btnPickOriginal.setOnClickListener {
            try {
                openOriginal.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
        btnPickReference.setOnClickListener {
            try {
                openReference.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
        btnAddMergeFiles.setOnClickListener {
            try {
                openMergeFiles.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
        btnClearMergeFiles.setOnClickListener { clearMergeFiles() }
        btnFix.setOnClickListener { startFix() }
        btnMerge.setOnClickListener { startMerge() }
        btnSave.setOnClickListener { requestSave() }
        btnAnother.setOnClickListener { chooseAnother() }
        btnAbout.setOnClickListener { showAbout() }
        btnSupport.setOnClickListener { showSupport() }

        if (savedInstanceState != null) {
            val deviation = savedInstanceState.getFloat(KEY_DEVIATION, 30f)
            sliderDeviation.value = deviation.coerceIn(10f, 100f)
            cbFillElevation.isChecked = savedInstanceState.getBoolean(KEY_FILL_ELEVATION, true)
            cbFollowReference.isChecked = savedInstanceState.getBoolean(KEY_FOLLOW_REFERENCE, false)
            cbDetectPauses.isChecked = savedInstanceState.getBoolean(KEY_DETECT_PAUSES, false)
            cbRepairAutoPause.isChecked = savedInstanceState.getBoolean(KEY_REPAIR_AUTO_PAUSE, true)
            cbRoadSnap.isChecked = savedInstanceState.getBoolean(KEY_ROAD_SNAP, false)
            etRoadSnapDeviation.setText(
                savedInstanceState.getString(KEY_ROAD_SNAP_DEVIATION, "10")
            )
            spRoadSnapProfile.setSelection(
                savedInstanceState.getInt(KEY_ROAD_SNAP_PROFILE, 0)
                    .coerceIn(0, roadSnapProfiles.size - 1)
            )
            mode = savedInstanceState.getInt(KEY_MODE, Mode.FIX.ordinal).let { ordinal ->
                Mode.values().getOrNull(ordinal) ?: Mode.FIX
            }
        }

        modeGroup.check(
            when (mode) {
                Mode.MERGE -> R.id.btnModeMerge
                Mode.PHOTO -> R.id.btnModePhoto
                Mode.FIX -> R.id.btnModeFix
            }
        )
        updateDeviationLabel(sliderDeviation.value)
        updateModeUi()
        updateRoadSnapUi()
        updateFileUi()
        renderMergeFiles()

        if (savedInstanceState != null) {
            savedInstanceState.getString(KEY_ORIGINAL_URI)?.let { loadOriginal(Uri.parse(it)) }
            savedInstanceState.getString(KEY_REFERENCE_URI)?.let { loadReference(Uri.parse(it)) }
            savedInstanceState.getStringArrayList(KEY_MERGE_URIS)?.let { saved ->
                loadMergeUris(saved.map { Uri.parse(it) }, replace = true)
            }
            photoShareController.restore(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putInt(KEY_MODE, mode.ordinal)
        outState.putFloat(KEY_DEVIATION, sliderDeviation.value)
        outState.putBoolean(KEY_FILL_ELEVATION, cbFillElevation.isChecked)
        outState.putBoolean(KEY_FOLLOW_REFERENCE, cbFollowReference.isChecked)
        outState.putBoolean(KEY_DETECT_PAUSES, cbDetectPauses.isChecked)
        outState.putBoolean(KEY_REPAIR_AUTO_PAUSE, cbRepairAutoPause.isChecked)
        outState.putBoolean(KEY_ROAD_SNAP, cbRoadSnap.isChecked)
        outState.putString(KEY_ROAD_SNAP_DEVIATION, etRoadSnapDeviation.text.toString())
        outState.putInt(KEY_ROAD_SNAP_PROFILE, spRoadSnapProfile.selectedItemPosition)
        originalSelection?.let { outState.putString(KEY_ORIGINAL_URI, it.uri.toString()) }
        referenceSelection?.let { outState.putString(KEY_REFERENCE_URI, it.uri.toString()) }
        outState.putStringArrayList(
            KEY_MERGE_URIS,
            ArrayList(mergeSelections.map { it.uri.toString() })
        )
        photoShareController.saveState(outState)
    }

    override fun onDestroy() {
        progressHandler.removeCallbacks(progressTicker)
        dismissUpdateDialog()
        updateExecutor.shutdownNow()
        photoShareController.destroy()
        super.onDestroy()
        executor.shutdownNow()
    }

    private fun updateDeviationLabel(value: Float) {
        tvDeviationValue.text = getString(R.string.deviation_value, value.roundToInt())
    }

    private fun clearResult() {
        lastRoadSnap = null
        lastRoadSnapWarnings = emptyList()
        if (lastResult == null && lastMergeResult == null) return
        lastResult = null
        lastMergeResult = null
        resultCard.visibility = View.GONE
        resultPreviewRow.visibility = View.GONE
        tvWarning.visibility = View.GONE
        btnSave.isEnabled = false
    }

    private fun updateRoadSnapUi() {
        val enabled = cbRoadSnap.isChecked
        roadSnapOptions.visibility = if (enabled) View.VISIBLE else View.GONE
        tvReferenceTitle.setText(
            if (enabled) R.string.road_snap_reference_optional else R.string.step_reference
        )
    }

    private fun roadSnapProfileValue(): String {
        return roadSnapProfiles[spRoadSnapProfile.selectedItemPosition
            .coerceIn(0, roadSnapProfiles.size - 1)]
    }

    private fun roadSnapProfileLabel(profile: String): String {
        return getString(
            when (profile) {
                "pedestrian" -> R.string.road_snap_profile_pedestrian
                "bicycle" -> R.string.road_snap_profile_bicycle
                else -> R.string.road_snap_profile_auto
            }
        )
    }

    private fun roadSnapDeviationValue(): Double {
        return etRoadSnapDeviation.text?.toString()?.trim()?.toDoubleOrNull()
            ?.coerceIn(0.0, 500.0) ?: 10.0
    }

    private fun roadSnapErrorMessage(error: RoadSnapException): String {
        return when (error.code) {
            "network" -> getString(R.string.road_snap_error_network)
            "timeout" -> getString(R.string.road_snap_error_timeout)
            "rate_limited", "too_many_requests" -> getString(R.string.road_snap_error_rate_limited)
            "server_error" -> getString(R.string.road_snap_error_server)
            "bad_request", "bad_response" -> getString(R.string.road_snap_error_bad_request)
            "not_enough_points" -> getString(R.string.road_snap_error_not_enough_points)
            "no_match" -> getString(R.string.road_snap_error_no_match)
            "invalid_input", "payload_too_large" -> getString(R.string.road_snap_error_invalid_input)
            else -> getString(R.string.road_snap_error_generic, error.message ?: error.code)
        }
    }

    private fun roadSnapWarningText(code: String): String {
        val value = code.lowercase()
        return when {
            value.contains("still_off_road") ->
                getString(R.string.warning_road_snap_still_off_road)
            value.contains("no_match") || value.contains("no_matched") ->
                getString(R.string.warning_road_snap_no_match)
            value.startsWith("partial") ->
                getString(R.string.warning_road_snap_partial)
            value.startsWith("chunk_") && value.contains("partial") ->
                getString(R.string.warning_road_snap_chunk_partial)
            value.startsWith("chunk_") && value.contains("failed") ->
                getString(R.string.warning_road_snap_chunk_failed)
            else -> getString(R.string.warning_road_snap_generic, code)
        }
    }

    private fun updateModeUi() {
        fixContent.visibility = if (mode == Mode.FIX) View.VISIBLE else View.GONE
        mergeContent.visibility = if (mode == Mode.MERGE) View.VISIBLE else View.GONE
        photoContent.visibility = if (mode == Mode.PHOTO) View.VISIBLE else View.GONE
        btnAnother.setText(
            if (mode == Mode.FIX) R.string.process_another else R.string.process_another_merge
        )
    }

    private fun updateFileUi() {
        val original = originalSelection
        if (original == null) {
            tvOriginalName.setText(R.string.file_not_selected)
            tvOriginalInfo.visibility = View.GONE
            originalPreview.setPreview(null)
            originalPreview.visibility = View.GONE
            btnPickOriginal.setText(R.string.choose_gpx)
        } else {
            tvOriginalName.text = original.name
            val parts = mutableListOf<String>()
            parts.add(
                resources.getQuantityString(
                    R.plurals.points_count,
                    original.info.points,
                    original.info.points
                )
            )
            original.info.durationSeconds?.let { parts.add(Geo.formatDuration(it)) }
            parts.add(Geo.formatDistance(original.info.distanceMeters))
            tvOriginalInfo.text = parts.joinToString(" · ")
            tvOriginalInfo.visibility = View.VISIBLE
            originalPreview.setPreview(original.preview)
            originalPreview.visibility =
                if (original.preview?.isEmpty == false) View.VISIBLE else View.GONE
            btnPickOriginal.setText(R.string.change_gpx)
        }

        val reference = referenceSelection
        if (reference == null) {
            tvReferenceName.setText(
                if (cbRoadSnap.isChecked) R.string.road_snap_reference_not_needed
                else R.string.file_not_selected
            )
            tvReferenceInfo.visibility = View.GONE
            referencePreview.setPreview(null)
            referencePreview.visibility = View.GONE
            btnPickReference.setText(R.string.choose_gpx)
        } else {
            tvReferenceName.text = reference.name
            val parts = mutableListOf<String>()
            parts.add(
                resources.getQuantityString(
                    R.plurals.points_count,
                    reference.info.points,
                    reference.info.points
                )
            )
            parts.add(Geo.formatDistance(reference.info.distanceMeters))
            tvReferenceInfo.text = parts.joinToString(" · ")
            tvReferenceInfo.visibility = View.VISIBLE
            referencePreview.setPreview(reference.preview)
            referencePreview.visibility =
                if (reference.preview?.isEmpty == false) View.VISIBLE else View.GONE
            btnPickReference.setText(R.string.change_gpx)
        }
        updateActionButtons()
    }

    private fun updateActionButtons() {
        val hasOutput = lastResult != null || lastMergeResult != null
        btnFix.isEnabled = !processing && originalSelection != null &&
            (referenceSelection != null || cbRoadSnap.isChecked)
        btnMerge.isEnabled = !processing && mergeSelections.size >= 2
        btnPickOriginal.isEnabled = !processing
        btnPickReference.isEnabled = !processing
        btnAddMergeFiles.isEnabled = !processing
        btnClearMergeFiles.isEnabled = !processing && mergeSelections.isNotEmpty()
        btnSave.isEnabled = !processing && !saving && hasOutput
        btnAnother.isEnabled = !processing && !saving
        btnModeFix.isEnabled = !processing
        btnModeMerge.isEnabled = !processing
        btnModePhoto.isEnabled = !processing
        if (!processing) {
            btnFix.setText(R.string.fix_button)
            btnMerge.setText(R.string.merge_button)
        }
    }

    private fun loadOriginal(uri: Uri) {
        if (processing) return
        clearResult()
        val token = ++originalLoadToken
        val name = displayName(uri)
        originalSelection = null
        tvOriginalName.text = name
        tvOriginalInfo.setText(R.string.loading_file)
        tvOriginalInfo.visibility = View.VISIBLE
        updateActionButtons()

        executor.execute {
            try {
                val bytes = readBytes(uri)
                val info = FixEngine.inspectOriginal(bytes)
                val preview = TrackPreviewBuilder.fromBytes(bytes)
                runOnUiThread {
                    if (token != originalLoadToken || isFinishing || isDestroyed) return@runOnUiThread
                    originalSelection = OriginalSelection(uri, name, info, preview)
                    updateFileUi()
                }
            } catch (e: Exception) {
                Log.e(TAG, "Cannot read original track", e)
                runOnUiThread {
                    if (token != originalLoadToken || isFinishing || isDestroyed) return@runOnUiThread
                    originalSelection = null
                    updateFileUi()
                    showLoadError(e)
                }
            }
        }
    }

    private fun loadReference(uri: Uri) {
        if (processing) return
        clearResult()
        val token = ++referenceLoadToken
        val name = displayName(uri)
        referenceSelection = null
        tvReferenceName.text = name
        tvReferenceInfo.setText(R.string.loading_file)
        tvReferenceInfo.visibility = View.VISIBLE
        updateActionButtons()

        executor.execute {
            try {
                val bytes = readBytes(uri)
                val info = FixEngine.inspectReference(bytes)
                val preview = TrackPreviewBuilder.fromReferenceBytes(bytes)
                runOnUiThread {
                    if (token != referenceLoadToken || isFinishing || isDestroyed) return@runOnUiThread
                    referenceSelection = ReferenceSelection(uri, name, info, preview)
                    updateFileUi()
                }
            } catch (e: Exception) {
                Log.e(TAG, "Cannot read reference track", e)
                runOnUiThread {
                    if (token != referenceLoadToken || isFinishing || isDestroyed) return@runOnUiThread
                    referenceSelection = null
                    updateFileUi()
                    showLoadError(e)
                }
            }
        }
    }

    private fun addMergeUris(uris: List<Uri>) {
        if (processing) return
        val existing = mergeSelections.map { it.uri.toString() }.toSet()
        val newUris = uris.filter { it.toString() !in existing }
        if (newUris.isEmpty()) return
        newUris.forEach { rememberReadPermission(it) }
        loadMergeUris(newUris, replace = false)
    }

    private fun loadMergeUris(uris: List<Uri>, replace: Boolean) {
        if (uris.isEmpty() || processing) return
        clearResult()
        val token = ++mergeLoadToken
        val snapshot = uris.toList()
        tvMergeSummary.setText(R.string.loading_files)
        tvMergeSummary.visibility = View.VISIBLE
        setProcessing(true)
        tvProgressText.setText(R.string.loading_files)

        executor.execute {
            val loaded = mutableListOf<MergeSelection>()
            var failure: Pair<String, Exception>? = null
            for (uri in snapshot) {
                val name = displayName(uri)
                try {
                    val bytes = readBytes(uri)
                    val info = MergeEngine.inspect(bytes)
                    val preview = TrackPreviewBuilder.fromBytes(bytes)
                    loaded.add(MergeSelection(uri, name, info, preview))
                } catch (e: Exception) {
                    Log.e(TAG, "Cannot read merge track $name", e)
                    if (failure == null) failure = name to e
                }
            }
            runOnUiThread {
                if (token != mergeLoadToken || isFinishing || isDestroyed) return@runOnUiThread
                if (replace) mergeSelections.clear()
                for (selection in loaded) {
                    if (mergeSelections.none { it.uri == selection.uri }) {
                        mergeSelections.add(selection)
                    }
                }
                renderMergeFiles()
                setProcessing(false)
                if (failure != null) {
                    showMergeLoadError(failure.first, failure.second)
                }
            }
        }
    }

    private fun renderMergeFiles() {
        mergeFileList.removeAllViews()
        for (selection in mergeSelections) {
            val row = layoutInflater.inflate(R.layout.item_merge_file, mergeFileList, false)
            row.findViewById<TextView>(R.id.tvMergeItemName).text = selection.name
            row.findViewById<TextView>(R.id.tvMergeItemInfo).text =
                mergeFileInfoText(selection.info)
            row.findViewById<View>(R.id.btnMergeItemRemove).setOnClickListener {
                removeMergeSelection(selection.uri)
            }
            val previewView = row.findViewById<TrackPreviewView>(R.id.mergeItemPreview)
            previewView.setPreview(selection.preview)
            previewView.visibility =
                if (selection.preview?.isEmpty == false) View.VISIBLE else View.GONE
            mergeFileList.addView(row)
        }

        val empty = mergeSelections.isEmpty()
        tvMergeEmpty.visibility = if (empty) View.VISIBLE else View.GONE
        btnClearMergeFiles.visibility = if (empty) View.GONE else View.VISIBLE
        tvMergeSummary.visibility = if (empty) View.GONE else View.VISIBLE
        if (!empty) {
            tvMergeSummary.text = getString(
                R.string.merge_count,
                mergeSelections.size,
                mergeSelections.sumOf { it.info.points }
            )
        }
        updateActionButtons()
    }

    private fun mergeFileInfoText(info: MergeFileInfo): String {
        val points = resources.getQuantityString(
            R.plurals.points_count,
            info.points,
            info.points
        )
        val period = "${mergeTimeFormatter.format(info.startTime)} — " +
            mergeTimeFormatter.format(info.endTime)
        return getString(
            R.string.merge_file_info,
            points,
            period,
            Geo.formatDistance(info.distanceMeters)
        )
    }

    private fun removeMergeSelection(uri: Uri) {
        if (processing) return
        clearResult()
        mergeSelections.removeAll { it.uri == uri }
        renderMergeFiles()
    }

    private fun clearMergeFiles() {
        if (processing) return
        clearResult()
        mergeSelections.clear()
        renderMergeFiles()
    }

    private fun startFix() {
        if (processing) return
        val original = originalSelection ?: return
        val snapEnabled = cbRoadSnap.isChecked
        if (referenceSelection == null && !snapEnabled) return
        if (snapEnabled && !roadSnapPreferences.getBoolean(KEY_ROAD_SNAP_CONSENT, false)) {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.road_snap_consent_title)
                .setMessage(R.string.road_snap_consent_message)
                .setPositiveButton(R.string.road_snap_continue) { _, _ ->
                    roadSnapPreferences.edit()
                        .putBoolean(KEY_ROAD_SNAP_CONSENT, true)
                        .apply()
                    startFixNow()
                }
                .setNegativeButton(R.string.close, null)
                .show()
            return
        }
        startFixNow()
    }

    private fun startFixNow() {
        val original = originalSelection ?: return
        val reference = referenceSelection
        val snapEnabled = cbRoadSnap.isChecked
        if (!snapEnabled && reference == null) return
        if (processing) return

        lastResult = null
        lastMergeResult = null
        lastRoadSnap = null
        lastRoadSnapWarnings = emptyList()
        resultCard.visibility = View.GONE
        resultPreviewRow.visibility = View.GONE
        tvWarning.visibility = View.GONE
        setProcessing(true, snapEnabled)

        val settings = FixSettings(
            maxDeviationMeters = sliderDeviation.value.toDouble(),
            fillMissingElevation = cbFillElevation.isChecked,
            followReference = cbFollowReference.isChecked,
            detectPauses = cbDetectPauses.isChecked,
            repairAutoPause = cbRepairAutoPause.isChecked,
            roadSnapMaxDeviationMeters = roadSnapDeviationValue(),
            roadSnapProfile = roadSnapProfileValue(),
            roadSnapReplaceAll = false
        )
        val endpoint = getString(R.string.road_snap_endpoint)
        executor.execute {
            try {
                val originalBytes = readBytes(original.uri)
                var roadSnapSummary: RoadSnapSummary? = null
                var roadSnapWarnings: List<String> = emptyList()
                val result = if (snapEnabled) {
                    val snapResult = FixEngine.processRoadSnap(
                        originalBytes = originalBytes,
                        originalName = original.name,
                        settings = settings,
                        endpoint = endpoint,
                        onAttempt = { attempt ->
                            runOnUiThread {
                                if (isFinishing || isDestroyed || !processing) return@runOnUiThread
                                tvProgressText.text = if (attempt.retrying) {
                                    getString(
                                        R.string.road_snap_progress_retry,
                                        attempt.attempt,
                                        attempt.maxAttempts
                                    )
                                } else {
                                    getString(
                                        R.string.road_snap_progress_attempt,
                                        attempt.attempt,
                                        attempt.maxAttempts
                                    )
                                }
                            }
                        }
                    )
                    roadSnapSummary = snapResult.snap
                    roadSnapWarnings = snapResult.warnings
                    snapResult.result
                } else {
                    val referenceBytes = readBytes(reference!!.uri)
                    FixEngine.process(
                        originalBytes = originalBytes,
                        originalName = original.name,
                        referenceBytes = referenceBytes,
                        settings = settings
                    )
                }
                val before = TrackPreviewBuilder.fromBytes(originalBytes)
                val after = TrackPreviewBuilder.fromFixResult(originalBytes, result.outputBytes)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    lastResult = result
                    lastMergeResult = null
                    lastRoadSnap = roadSnapSummary
                    lastRoadSnapWarnings = roadSnapWarnings
                    setProcessing(false)
                    showResult(result, before, after)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Cannot process track", e)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    setProcessing(false)
                    if (e is RoadSnapException) {
                        Toast.makeText(this, roadSnapErrorMessage(e), Toast.LENGTH_LONG).show()
                    } else {
                        showProcessError(e)
                    }
                }
            }
        }
    }

    private fun startMerge() {
        if (processing || mergeSelections.size < 2) return
        val requested = mergeSelections.toList()
        lastResult = null
        lastMergeResult = null
        lastRoadSnap = null
        lastRoadSnapWarnings = emptyList()
        resultCard.visibility = View.GONE
        resultPreviewRow.visibility = View.GONE
        tvWarning.visibility = View.GONE
        setProcessing(true)

        executor.execute {
            try {
                val items = requested.map { MergeItem(it.name, readBytes(it.uri)) }
                val result = MergeEngine.merge(items)
                val before = TrackPreviewBuilder.fromInputList(items.map { it.bytes })
                val after = TrackPreviewBuilder.fromBytes(result.outputBytes)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    lastResult = null
                    lastMergeResult = result
                    setProcessing(false)
                    showMergeResult(result, before, after)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Cannot merge tracks", e)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    setProcessing(false)
                    Toast.makeText(
                        this,
                        mergeErrorMessage(e),
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }
    }

    private fun setProcessing(value: Boolean, roadSnap: Boolean = false) {
        processing = value
        progressHandler.removeCallbacks(progressTicker)
        progressRow.visibility = if (value) View.VISIBLE else View.GONE
        if (value) {
            progressStartedAt = SystemClock.elapsedRealtime()
            tvProgressText.text = if (roadSnap) {
                getString(
                    R.string.road_snap_progress_attempt,
                    1,
                    RoadSnapClient.DEFAULT_MAX_ATTEMPTS
                )
            } else {
                getString(R.string.processing)
            }
            tvProgressHint.visibility = if (roadSnap) View.VISIBLE else View.GONE
            tvProgressElapsed.visibility = View.VISIBLE
            updateProgressElapsed()
            progressHandler.postDelayed(progressTicker, 1000L)
            btnFix.setText(R.string.processing)
            btnMerge.setText(R.string.processing)
        } else {
            tvProgressText.setText(R.string.processing)
            tvProgressElapsed.visibility = View.GONE
            tvProgressHint.visibility = View.GONE
        }
        updateActionButtons()
    }

    private fun updateProgressElapsed() {
        if (!processing) return
        val elapsed = ((SystemClock.elapsedRealtime() - progressStartedAt) / 1000L).coerceAtLeast(0L)
        tvProgressElapsed.text = getString(R.string.road_snap_progress_elapsed, elapsed)
    }

    private fun showResult(
        result: ProcessResult,
        before: TrackPreview?,
        after: TrackPreview?
    ) {
        val stats = result.stats
        val lines = mutableListOf<String>()
        lastRoadSnap?.let { snap ->
            lines.add(getString(R.string.summary_road_snap_service))
            lines.add(getString(R.string.summary_road_snap_profile, roadSnapProfileLabel(snap.profile)))
            lines.add(
                getString(
                    R.string.summary_road_snap_matched,
                    snap.matchedCount,
                    snap.considered
                )
            )
            lines.add(
                getString(
                    R.string.summary_road_snap_before,
                    Geo.formatDistance(snap.averageDeviationBefore),
                    Geo.formatDistance(snap.maxDeviationBefore)
                )
            )
            lines.add(
                getString(
                    R.string.summary_road_snap_after,
                    Geo.formatDistance(snap.averageDeviationAfter),
                    Geo.formatDistance(snap.maxDeviationAfter)
                )
            )
        }
        if (stats.reconstructedCoordinates > 0) {
            lines.add(
                getString(
                    R.string.summary_reconstructed,
                    stats.reconstructedCoordinates
                )
            )
        }
        if (stats.insertedPoints > 0) {
            lines.add(getString(R.string.summary_inserted, stats.insertedPoints))
        }
        if (stats.fixedCoordinates > 0 || stats.missingCoordinates > 0 ||
            (result.correctionDurationSeconds ?: 0.0) > 0.0
        ) {
            lines.add(
                getString(
                    R.string.summary_corrected,
                    Geo.formatDuration((result.correctionDurationSeconds ?: 0.0).toLong()),
                    Geo.formatDistance(result.correctionDistanceMeters ?: 0.0)
                )
            )
        }
        if (stats.frozenCoordinates > 0) {
            lines.add(getString(R.string.summary_frozen, stats.frozenCoordinates, stats.frozenRuns))
        }
        if (stats.filledElevations > 0) {
            lines.add(getString(R.string.summary_elevation, stats.filledElevations))
        }
        if (stats.pausePointsExcluded > 0) {
            lines.add(
                getString(
                    R.string.summary_pauses,
                    stats.pausePointsExcluded,
                    Geo.formatDuration(stats.pauseSecondsExcluded)
                )
            )
        }
        if (stats.unresolvedPoints > 0) {
            lines.add(getString(R.string.summary_unresolved, stats.unresolvedPoints))
        }
        lines.add(
            getString(
                R.string.summary_quality,
                qualitySpeedValue(result.qualityBefore.maxSpeedRatio),
                qualitySpeedValue(result.qualityAfter.maxSpeedRatio)
            )
        )
        if (stats.maxDeviationAfter > 0.0 || stats.maxDeviationAfterCapped) {
            if (stats.maxDeviationAfterCapped) {
                lines.add(getString(R.string.summary_maxdev_capped, Geo.formatDistance(300.0)))
            } else {
                lines.add(getString(R.string.summary_maxdev, Geo.formatDistance(stats.maxDeviationAfter)))
            }
        }
        if (stats.fixedCoordinates == 0 && stats.unresolvedPoints == 0 &&
            (lastRoadSnap?.changedCount ?: 0) == 0
        ) {
            lines.add(getString(R.string.summary_clean))
        }
        tvResultSummary.text = lines.joinToString("\n")

        val warningLines = mutableListOf<String>()
        if (FixWarning.LARGE_CHANGES in result.warnings) {
            warningLines.add(getString(R.string.warning_large_changes))
        }
        if (FixWarning.NO_REFERENCE_COVERAGE in result.warnings) {
            warningLines.add(getString(R.string.warning_no_reference_coverage))
        }
        if (FixWarning.REFERENCE_SEGMENTS in result.warnings) {
            warningLines.add(getString(R.string.warning_reference_segments))
        }
        if (FixWarning.NO_GPS_RECONSTRUCTED in result.warnings) {
            warningLines.add(getString(R.string.warning_no_gps_reconstructed))
        }
        for (warning in lastRoadSnapWarnings) {
            val line = roadSnapWarningText(warning)
            if (warningLines.none { it == line }) warningLines.add(line)
        }
        if (warningLines.isNotEmpty()) {
            tvWarning.text = warningLines.joinToString("\n\n")
            tvWarning.visibility = View.VISIBLE
        } else {
            tvWarning.visibility = View.GONE
        }

        showResultCard(before, after)
    }

    private fun qualitySpeedValue(value: Double): String {
        if (!value.isFinite() || value <= 0.0) return "—"
        return String.format(Locale.US, "%.1f×", value)
    }

    private fun showMergeResult(
        result: MergeResult,
        before: TrackPreview?,
        after: TrackPreview?
    ) {
        val lines = mutableListOf<String>()
        lines.add(
            getString(
                R.string.merge_summary_sources,
                result.contributedSources,
                result.inputSourceCount
            )
        )
        lines.add(getString(R.string.merge_summary_points, result.totalPoints))
        lines.add(getString(R.string.merge_summary_segments, result.segmentCount))
        if (result.trimmedPoints > 0) {
            lines.add(getString(R.string.merge_summary_trimmed, result.trimmedPoints))
        }
        result.startTime?.let { start ->
            result.endTime?.let { end ->
                lines.add(
                    getString(
                        R.string.merge_summary_period,
                        formatMergeTime(start),
                        formatMergeTime(end)
                    )
                )
            }
        }
        lines.add(getString(R.string.merge_summary_distance, Geo.formatDistance(result.distanceMeters)))
        tvResultSummary.text = lines.joinToString("\n")

        val warningLines = mutableListOf<String>()
        if (result.skippedSources.isNotEmpty()) {
            warningLines.add(
                getString(
                    R.string.merge_warning_skipped,
                    result.skippedSources.joinToString(", ")
                )
            )
        }
        if (result.contributedSources < 2) {
            warningLines.add(getString(R.string.merge_warning_single))
        }
        if (warningLines.isNotEmpty()) {
            tvWarning.text = warningLines.joinToString("\n\n")
            tvWarning.visibility = View.VISIBLE
        } else {
            tvWarning.visibility = View.GONE
        }

        showResultCard(before, after)
    }

    private fun showResultCard(before: TrackPreview?, after: TrackPreview?) {
        resultBeforePreview.setPreview(before)
        resultAfterPreview.setPreview(after)
        val hasPreview = (before?.isEmpty == false) || (after?.isEmpty == false)
        resultPreviewRow.visibility = if (hasPreview) View.VISIBLE else View.GONE
        resultCard.visibility = View.VISIBLE
        updateActionButtons()
        scrollView.post {
            scrollView.smoothScrollTo(0, resultCard.top)
        }
    }

    private fun formatMergeTime(time: Instant): String {
        return mergeTimeFormatter.format(time)
    }

    private fun requestSave() {
        val name = lastResult?.suggestedName ?: lastMergeResult?.suggestedName ?: return
        try {
            createDocument.launch(name)
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, R.string.error_save, Toast.LENGTH_LONG).show()
        }
    }

    private fun saveResult(uri: Uri) {
        val bytes = lastResult?.outputBytes ?: lastMergeResult?.outputBytes ?: return
        if (saving) return
        saving = true
        btnSave.isEnabled = false
        btnSave.setText(R.string.saving)

        executor.execute {
            try {
                // "wt" truncates an existing file. Without it, saving over a
                // larger document can leave a tail of the old track behind.
                contentResolver.openOutputStream(uri, "wt")?.use { output ->
                    output.write(bytes)
                    output.flush()
                } ?: throw GpxException("cannot open output stream")
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    saving = false
                    btnSave.setText(R.string.save_gpx)
                    updateActionButtons()
                    Toast.makeText(this, R.string.saved, Toast.LENGTH_SHORT).show()
                }
            } catch (e: Exception) {
                Log.e(TAG, "Cannot save GPX", e)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    saving = false
                    btnSave.setText(R.string.save_gpx)
                    updateActionButtons()
                    Toast.makeText(this, R.string.error_save, Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun chooseAnother() {
        if (mode == Mode.MERGE) {
            clearMergeFiles()
            try {
                openMergeFiles.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        } else {
            originalSelection = null
            lastResult = null
            lastMergeResult = null
            lastRoadSnap = null
            lastRoadSnapWarnings = emptyList()
            resultCard.visibility = View.GONE
            resultPreviewRow.visibility = View.GONE
            tvWarning.visibility = View.GONE
            updateFileUi()
            try {
                openOriginal.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun showLoadError(e: Exception) {
        val message = when {
            e.message?.contains("too large", ignoreCase = true) == true ->
                getString(R.string.file_too_large_hint)
            e is GpxException -> getString(R.string.error_invalid_gpx)
            else -> getString(R.string.error_read)
        }
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    private fun showMergeLoadError(name: String, e: Exception) {
        Toast.makeText(this, mergeErrorMessage(e, name), Toast.LENGTH_LONG).show()
    }

    private fun showProcessError(e: Exception) {
        val message = when {
            e.message?.contains("too large", ignoreCase = true) == true ->
                getString(R.string.file_too_large_hint)
            e.message?.contains("no moving intervals", ignoreCase = true) == true ->
                getString(R.string.error_no_moving_intervals)
            e is GpxException -> getString(R.string.error_invalid_gpx)
            else -> getString(R.string.error_generic, e.message ?: getString(R.string.error_read))
        }
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    private fun mergeErrorMessage(e: Exception, name: String? = null): String {
        return when {
            e is MergeException && e.reason == MergeException.Reason.NO_TIME -> {
                if (name != null) getString(R.string.error_merge_no_time, name)
                else getString(R.string.error_invalid_gpx)
            }
            e is MergeException && e.reason == MergeException.Reason.NO_COORDINATES -> {
                if (name != null) getString(R.string.error_merge_no_coordinates, name)
                else getString(R.string.error_invalid_gpx)
            }
            e is MergeException && e.reason == MergeException.Reason.TOO_FEW_FILES ->
                getString(R.string.error_merge_need_two)
            e is MergeException && e.reason == MergeException.Reason.EMPTY_RESULT ->
                getString(R.string.error_merge_empty)
            e.message?.contains("too large", ignoreCase = true) == true ->
                getString(R.string.file_too_large_hint)
            e is GpxException -> getString(R.string.error_invalid_gpx)
            else -> getString(R.string.error_generic, e.message ?: getString(R.string.error_read))
        }
    }

    private fun showAbout() {
        val view = layoutInflater.inflate(R.layout.dialog_about, null)
        view.findViewById<TextView>(R.id.tvAboutVersion).text =
            getString(R.string.about_version, currentVersionName())
        val telegram = view.findViewById<TextView>(R.id.tvAboutTelegram)
        telegram.text = telegramLinkText(telegram.textSize)
        telegram.setOnClickListener { openTelegram() }
        view.findViewById<View>(R.id.rowAboutUpdate).setOnClickListener {
            openTelegramChannel()
        }
        view.findViewById<View>(R.id.rowAboutCheckUpdates).setOnClickListener {
            showUpdatesMenu()
        }
        view.findViewById<View>(R.id.btnAboutBugReport).setOnClickListener {
            showBugReport()
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.about_title)
            .setView(view)
            .setPositiveButton(R.string.close, null)
            .show()
    }

    private fun showBugReport() {
        val view = layoutInflater.inflate(R.layout.dialog_bug_report, null)
        val filesView = view.findViewById<TextView>(R.id.tvBugReportFiles)
        bugReportFilesView = filesView
        renderBugReportFiles()

        val comment = view.findViewById<EditText>(R.id.etBugReportComment)
        val email = view.findViewById<EditText>(R.id.etBugReportEmail)
        val status = view.findViewById<TextView>(R.id.tvBugReportStatus)
        val send = view.findViewById<View>(R.id.btnBugReportSend)
        val openIssue = view.findViewById<View>(R.id.btnBugReportOpenIssue)
        val consent = view.findViewById<MaterialCheckBox>(R.id.cbBugReportConsent)
        send.isEnabled = false
        consent.setOnCheckedChangeListener { _, checked ->
            send.isEnabled = checked
        }

        view.findViewById<View>(R.id.btnBugReportChoose).setOnClickListener {
            try {
                openBugReportFiles.launch(arrayOf("*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
        openIssue.setOnClickListener {
            val url = openIssue.tag as? String ?: return@setOnClickListener
            openExternalLink(url, "GitHub issue")
        }
        send.setOnClickListener {
            if (!consent.isChecked) {
                status.setText(R.string.bug_report_consent_required)
                return@setOnClickListener
            }
            val files = bugReportFiles.toList()
            val commentText = comment.text.toString()
            val emailText = email.text.toString()
            val validationError = BugReportClient.validate(files, commentText, emailText)
            if (validationError != null) {
                status.setText(validationErrorMessage(validationError))
                return@setOnClickListener
            }

            val meta = BugReportMeta(
                client = "android",
                version = currentVersionName(),
                mode = mode.name,
                settings = mapOf(
                    "deviation" to sliderDeviation.value,
                    "fillElevation" to cbFillElevation.isChecked,
                    "followReference" to cbFollowReference.isChecked,
                    "detectPauses" to cbDetectPauses.isChecked,
                    "roadSnap" to cbRoadSnap.isChecked,
                    "roadSnapDeviation" to roadSnapDeviationValue(),
                    "roadSnapProfile" to roadSnapProfileValue()
                )
            )
            status.setText(R.string.bug_report_sending)
            send.isEnabled = false
            openIssue.visibility = View.GONE
            executor.execute {
                try {
                    val result = BugReportClient.submit(
                        getString(R.string.bug_report_endpoint),
                        files,
                        commentText,
                        emailText,
                        meta
                    )
                    runOnUiThread {
                        status.setText(R.string.bug_report_success)
                        openIssue.tag = result.issueUrl
                        openIssue.visibility = View.VISIBLE
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Cannot submit bug report", e)
                    runOnUiThread { status.setText(R.string.bug_report_error) }
                } finally {
                    runOnUiThread { send.isEnabled = consent.isChecked }
                }
            }
        }

        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.bug_report_title)
            .setView(view)
            .setNegativeButton(R.string.close, null)
            .show()
        dialog.setOnDismissListener {
            bugReportFilesView = null
        }
    }

    private fun addBugReportUris(uris: List<Uri>) {
        uris.forEach { uri ->
            runCatching {
                rememberReadPermission(uri)
                val file = BugReportFile(displayName(uri), readBytes(uri))
                bugReportFiles.add(file)
                if (bugReportFiles.sumOf { it.bytes.size } > BugReportClient.MAX_TOTAL_BYTES) {
                    bugReportFiles.remove(file)
                    Toast.makeText(this, R.string.bug_report_too_large, Toast.LENGTH_LONG).show()
                }
            }.onFailure { e ->
                Log.e(TAG, "Cannot read bug-report attachment", e)
                Toast.makeText(this, R.string.error_read, Toast.LENGTH_LONG).show()
            }
        }
        renderBugReportFiles()
    }

    private fun renderBugReportFiles() {
        val view = bugReportFilesView ?: return
        val header = getString(R.string.bug_report_selected) + " " + bugReportFiles.size
        val names = bugReportFiles.joinToString("\n") { it.name }
        view.text = if (names.isEmpty()) header else "$header\n$names"
    }

    private fun validationErrorMessage(error: BugReportValidationError): Int = when (error) {
        BugReportValidationError.NO_FILES -> R.string.bug_report_need_files
        BugReportValidationError.BAD_EXTENSION -> R.string.bug_report_wrong_extension
        BugReportValidationError.TOO_LARGE -> R.string.bug_report_too_large
        BugReportValidationError.NO_COMMENT -> R.string.bug_report_need_comment
        BugReportValidationError.BAD_EMAIL -> R.string.bug_report_invalid_email
    }

    /**
     * Builds the Telegram chat label with the same runner mark that is used on
     * photos. The white photo icon is tinted to the brand colour so it stays
     * visible on the light dialog background.
     */
    private fun telegramLinkText(textSize: Float): CharSequence {
        val prefix = getString(R.string.about_telegram_prefix)
        val suffix = getString(R.string.about_telegram_suffix)
        val placeholder = "\uFFFC"
        val text = SpannableString("$prefix $placeholder $suffix")
        val drawable = ContextCompat.getDrawable(this, R.drawable.ic_activity_run)
            ?.mutate() ?: return text
        drawable.setTint(ContextCompat.getColor(this, R.color.brand))
        val height = textSize.toInt().coerceAtLeast(1)
        val width = if (drawable.intrinsicHeight > 0) {
            (height * drawable.intrinsicWidth / drawable.intrinsicHeight)
                .coerceAtLeast(1)
        } else {
            height
        }
        drawable.setBounds(0, 0, width, height)
        val start = text.toString().indexOf(placeholder)
        if (start >= 0) {
            text.setSpan(
                ImageSpan(drawable, ImageSpan.ALIGN_CENTER),
                start,
                start + 1,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
            )
        }
        return text
    }

    private fun openTelegram() {
        openExternalLink(TELEGRAM_URL, "Telegram chat")
    }

    private fun openTelegramChannel() {
        openExternalLink(UPDATE_URL, "Telegram update channel")
    }

    private fun openGitHubPage() {
        openExternalLink(GitHubUpdate.REPO_URL, "GitHub repository")
    }

    private fun openExternalLink(url: String, label: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (e: Exception) {
            Log.e(TAG, "Cannot open $label link", e)
            Toast.makeText(this, R.string.error_open_link, Toast.LENGTH_LONG).show()
        }
    }

    private fun showUpdatesMenu() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.about_check_updates)
            .setMessage(R.string.updates_choice_message)
            .setPositiveButton(R.string.updates_check) { _, _ -> checkForUpdates() }
            .setNeutralButton(R.string.updates_open_github) { _, _ -> openGitHubPage() }
            .setNegativeButton(R.string.close, null)
            .show()
    }

    private fun checkForUpdates() {
        if (updateBusy) {
            Toast.makeText(this, R.string.update_busy, Toast.LENGTH_SHORT).show()
            return
        }
        updateBusy = true
        showUpdateProgress(
            getString(R.string.update_checking),
            getString(R.string.update_checking_hint),
            indeterminate = true
        )
        val currentVersion = currentVersionName()
        updateExecutor.execute {
            try {
                val release = GitHubUpdate.fetchLatest(currentVersion)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    dismissUpdateDialog()
                    updateBusy = false
                    when {
                        !GitHubUpdate.isNewer(release.version, currentVersion) ->
                            showLatestVersion(currentVersion)
                        release.apkUrl.isNullOrBlank() -> showUpdateError(
                            R.string.update_error_title,
                            getString(R.string.update_no_apk),
                            null
                        )
                        else -> showUpdateAvailable(release)
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Update check failed", e)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    dismissUpdateDialog()
                    updateBusy = false
                    showUpdateError(
                        R.string.update_error_title,
                        getString(R.string.update_error_message),
                        ::checkForUpdates
                    )
                }
            }
        }
    }

    private fun showLatestVersion(currentVersion: String) {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.update_latest_title)
            .setMessage(getString(R.string.update_latest_message, currentVersion))
            .setPositiveButton(R.string.close, null)
            .show()
    }

    private fun showUpdateAvailable(release: GitHubRelease) {
        val size = if (release.apkSize > 0L) {
            Formatter.formatShortFileSize(this, release.apkSize)
        } else {
            getString(R.string.update_size_unknown)
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.update_available_title)
            .setMessage(getString(R.string.update_available_message, release.version, size))
            .setPositiveButton(R.string.update_download) { _, _ -> downloadUpdate(release) }
            .setNegativeButton(R.string.update_later, null)
            .show()
    }

    private fun downloadUpdate(release: GitHubRelease) {
        if (updateBusy) {
            Toast.makeText(this, R.string.update_busy, Toast.LENGTH_SHORT).show()
            return
        }
        val apkUrl = release.apkUrl ?: return
        updateBusy = true
        showUpdateProgress(
            getString(R.string.update_downloading_title),
            getString(R.string.update_downloading_text, release.version),
            indeterminate = false
        )
        val currentVersion = currentVersionName()
        updateExecutor.execute {
            try {
                val directory = File(cacheDir, "updates").apply { mkdirs() }
                directory.listFiles()?.forEach { it.delete() }
                val target = File(directory, "TrackFix-${release.version}.apk")
                GitHubUpdate.downloadApk(
                    apkUrl,
                    target,
                    release.apkSize,
                    currentVersion
                ) { percent ->
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) updateProgress(percent)
                    }
                }
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    dismissUpdateDialog()
                    updateBusy = false
                    val archiveVersion = ApkVerifier.versionName(this, target)
                    val archiveCode = ApkVerifier.versionCode(this, target)
                    val installedCode = ApkVerifier.installedVersionCode(this)
                    val newerCode = installedCode == null ||
                        (archiveCode != null && archiveCode > installedCode)
                    if (!ApkVerifier.isSameApp(this, target) ||
                        archiveVersion != release.version ||
                        !newerCode
                    ) {
                        target.delete()
                        showUpdateError(
                            R.string.update_download_error_title,
                            getString(R.string.update_invalid_apk),
                            { downloadUpdate(release) }
                        )
                    } else {
                        installApk(target)
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Update download failed", e)
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    dismissUpdateDialog()
                    updateBusy = false
                    showUpdateError(
                        R.string.update_download_error_title,
                        getString(R.string.update_download_error_message),
                        { downloadUpdate(release) }
                    )
                }
            }
        }
    }

    private fun showUpdateProgress(
        title: String,
        message: String,
        indeterminate: Boolean
    ) {
        dismissUpdateDialog()
        val view = layoutInflater.inflate(R.layout.dialog_update_progress, null)
        val progress = view.findViewById<ProgressBar>(R.id.progressUpdate)
        val text = view.findViewById<TextView>(R.id.tvUpdateProgressText)
        progress.isIndeterminate = indeterminate
        if (!indeterminate) progress.progress = 0
        text.text = message
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(title)
            .setView(view)
            .setCancelable(false)
            .create()
        dialog.show()
        updateDialog = dialog
    }

    private fun updateProgress(percent: Int) {
        val dialog = updateDialog ?: return
        val progress = dialog.findViewById<ProgressBar>(R.id.progressUpdate) ?: return
        progress.isIndeterminate = false
        progress.progress = percent
        val text = dialog.findViewById<TextView>(R.id.tvUpdateProgressText) ?: return
        text.text = getString(R.string.update_download_progress, percent)
    }

    private fun dismissUpdateDialog() {
        updateDialog?.dismiss()
        updateDialog = null
    }

    private fun showUpdateError(
        titleRes: Int,
        message: String,
        retry: (() -> Unit)?
    ) {
        val builder = MaterialAlertDialogBuilder(this)
            .setTitle(titleRes)
            .setMessage(message)
        if (retry != null) {
            builder.setPositiveButton(R.string.update_retry) { _, _ -> retry() }
            builder.setNegativeButton(R.string.close, null)
        } else {
            builder.setPositiveButton(R.string.close, null)
        }
        builder.show()
    }

    private fun installApk(file: File) {
        if (!file.exists()) {
            Toast.makeText(this, R.string.update_download_error_message, Toast.LENGTH_LONG).show()
            return
        }
        if (!packageManager.canRequestPackageInstalls()) {
            pendingUpdateApk = file
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.update_permission_title)
                .setMessage(R.string.update_permission_message)
                .setPositiveButton(R.string.update_open_settings) { _, _ ->
                    openInstallPermissionSettings()
                }
                .setNegativeButton(R.string.update_later, null)
                .show()
            return
        }
        pendingUpdateApk = null
        val uri = FileProvider.getUriForFile(
            this,
            "$packageName.fileprovider",
            file
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            startActivity(intent)
        } catch (e: Exception) {
            Log.e(TAG, "Cannot open APK installer", e)
            Toast.makeText(this, R.string.update_install_error, Toast.LENGTH_LONG).show()
        }
    }

    private fun openInstallPermissionSettings() {
        try {
            installPermissionLauncher.launch(
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName")
                )
            )
        } catch (e: Exception) {
            Log.e(TAG, "Cannot open unknown sources settings", e)
            Toast.makeText(this, R.string.update_install_error, Toast.LENGTH_LONG).show()
        }
    }

    private fun currentVersionName(): String {
        return try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0"
        } catch (e: Exception) {
            "0"
        }
    }

    private fun showSupport() {
        val view = layoutInflater.inflate(R.layout.dialog_support, null)
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.support_title)
            .setView(view)
            .setPositiveButton(R.string.close, null)
            .create()
        view.findViewById<View>(R.id.imgDonate).setOnClickListener { openSupportLink() }
        dialog.show()
    }

    private fun openSupportLink() {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(SUPPORT_URL)))
        } catch (e: Exception) {
            Log.e(TAG, "Cannot open support link", e)
            Toast.makeText(this, R.string.error_open_link, Toast.LENGTH_LONG).show()
        }
    }

    private fun readBytes(uri: Uri): ByteArray {
        val input = contentResolver.openInputStream(uri)
            ?: throw GpxException("cannot open file")
        input.use { stream ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                total += read
                if (total > GpxCodec.MAX_FILE_BYTES) {
                    throw GpxException("file too large")
                }
                output.write(buffer, 0, read)
            }
            return output.toByteArray()
        }
    }

    private fun displayName(uri: Uri): String {
        var name: String? = null
        runCatching {
            contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (index >= 0) name = cursor.getString(index)
                }
            }
        }
        return name
            ?: uri.lastPathSegment?.substringAfterLast('/')?.let { Uri.decode(it) }
            ?: "track.gpx"
    }

    private fun rememberReadPermission(uri: Uri) {
        runCatching {
            contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        }
    }

    companion object {
        private const val TAG = "TrackFix"
        private const val ROAD_SNAP_PREFS = "trackfix-road-snap"
        private const val KEY_ROAD_SNAP_CONSENT = "consent"
        private const val KEY_ROAD_SNAP = "road_snap"
        private const val KEY_ROAD_SNAP_DEVIATION = "road_snap_deviation"
        private const val KEY_ROAD_SNAP_PROFILE = "road_snap_profile"
        private const val KEY_MODE = "mode"
        private const val KEY_DEVIATION = "deviation"
        private const val KEY_FILL_ELEVATION = "fill_elevation"
        private const val KEY_FOLLOW_REFERENCE = "follow_reference"
        private const val KEY_DETECT_PAUSES = "detect_pauses"
    private const val KEY_REPAIR_AUTO_PAUSE = "repair_auto_pause"
        private const val KEY_ORIGINAL_URI = "original_uri"
        private const val KEY_REFERENCE_URI = "reference_uri"
        private const val KEY_MERGE_URIS = "merge_uris"
        private const val SUPPORT_URL = "https://t.tb.ru/pm_short/AOdA22MAdsS"
        private const val TELEGRAM_URL = "https://t.me/+0oJbL1UtVVhkYzli"
        private const val UPDATE_URL = "https://t.me/trackFix"
    }
}

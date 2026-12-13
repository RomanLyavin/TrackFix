package com.trackfix.app.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import java.io.File

/**
 * Checks that a downloaded APK belongs to TrackFix and is signed with the
 * same certificate as the installed app. The system installer performs its
 * own check as well; this early check only gives a clear error message.
 */
object ApkVerifier {

    fun isSameApp(context: Context, file: File): Boolean {
        val packageManager = context.packageManager
        val archive = packageInfo(packageManager, file) ?: return false
        if (archive.packageName != context.packageName) return false
        val current = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                packageManager.getPackageInfo(
                    context.packageName,
                    PackageManager.GET_SIGNING_CERTIFICATES
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(
                    context.packageName,
                    PackageManager.GET_SIGNATURES
                )
            }
        } catch (e: Exception) {
            return false
        }
        return sameSigners(signers(archive), signers(current))
    }

    fun versionName(context: Context, file: File): String? =
        packageInfo(context.packageManager, file)?.versionName

    fun versionCode(context: Context, file: File): Long? =
        packageInfo(context.packageManager, file)?.let { info ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
        }

    fun installedVersionCode(context: Context): Long? =
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
        } catch (e: Exception) {
            null
        }

    private fun packageInfo(packageManager: PackageManager, file: File): PackageInfo? =
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                packageManager.getPackageArchiveInfo(
                    file.absolutePath,
                    PackageManager.GET_SIGNING_CERTIFICATES
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageArchiveInfo(
                    file.absolutePath,
                    PackageManager.GET_SIGNATURES
                )
            }
        } catch (e: Exception) {
            null
        }

    private fun signers(info: PackageInfo): Array<Signature>? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners
        } else {
            @Suppress("DEPRECATION")
            info.signatures
        }

    private fun sameSigners(
        first: Array<Signature>?,
        second: Array<Signature>?
    ): Boolean {
        if (first.isNullOrEmpty() || second.isNullOrEmpty()) return false
        // An APK signed by the same certificate plus an extra one must not
        // pass: the signer set has to match exactly, not just overlap.
        if (first.size != second.size) return false
        val secondBytes = second.map { it.toByteArray() }
        return first.all { signature ->
            val bytes = signature.toByteArray()
            secondBytes.any { it.contentEquals(bytes) }
        }
    }
}

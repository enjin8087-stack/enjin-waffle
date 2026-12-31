package com.singularity.mobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import kotlin.math.PI
import kotlin.math.sin

object WinAudioPlayer {
    fun playWinAlert(context: Context) {
        triggerHaptic(context)
        Thread {
            try {
                playCrystalChord()
            } catch (_: Exception) {}
        }.start()
    }

    @Suppress("DEPRECATION")
    private fun triggerHaptic(context: Context) {
        try {
            val pattern = longArrayOf(0, 220, 90, 220, 90, 350)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                vm?.defaultVibrator?.vibrate(VibrationEffect.createWaveform(pattern, -1))
            } else {
                val vib = context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                vib?.vibrate(VibrationEffect.createWaveform(pattern, -1))
            }
        } catch (_: Exception) {}
    }

    private fun playCrystalChord() {
        val sampleRate = 22050
        val noteDurationMs = 80
        val samplesPerNote = sampleRate * noteDurationMs / 1000
        val freqs = doubleArrayOf(1046.50, 1318.51, 1567.98)
        val totalSamples = samplesPerNote * freqs.size
        val pcm = ShortArray(totalSamples)

        for (n in freqs.indices) {
            val freq = freqs[n]
            val offset = n * samplesPerNote
            for (i in 0 until samplesPerNote) {
                val env = 1.0 - (i.toDouble() / samplesPerNote) * 0.7
                val sample = sin(2.0 * PI * freq * i / sampleRate) * env * 0.45
                pcm[offset + i] = (sample * Short.MAX_VALUE).toInt().toShort()
            }
        }

        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(sampleRate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(pcm.size * 2)
            .build()

        track.write(pcm, 0, pcm.size)
        track.play()
        Thread.sleep((noteDurationMs * freqs.size + 60).toLong())
        track.release()
    }
}

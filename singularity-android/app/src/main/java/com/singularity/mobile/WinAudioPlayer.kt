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
    fun playTiding(context: Context) {
        Thread {
            try {
                playToneSequence(
                    freqs = doubleArrayOf(880.0, 1318.51),
                    durationsMs = intArrayOf(55, 165),
                    volume = 0.35
                )
            } catch (_: Exception) {}
        }.start()
    }

    fun playWinAlert(context: Context) {
        triggerHaptic(context)
        Thread {
            try {
                playToneSequence(
                    freqs = doubleArrayOf(1046.50, 1318.51, 1567.98),
                    durationsMs = intArrayOf(75, 75, 120),
                    volume = 0.45
                )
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

    private fun playToneSequence(freqs: DoubleArray, durationsMs: IntArray, volume: Double) {
        val sampleRate = 22050
        val counts = IntArray(freqs.size) { i -> sampleRate * durationsMs[i] / 1000 }
        val totalSamples = counts.sum()
        val pcm = ShortArray(totalSamples)

        var offset = 0
        for (n in freqs.indices) {
            val freq = freqs[n]
            val len = counts[n]
            for (i in 0 until len) {
                val env = 1.0 - (i.toDouble() / len) * 0.78
                val sample = sin(2.0 * PI * freq * i / sampleRate) * env * volume
                pcm[offset + i] = (sample * Short.MAX_VALUE).toInt().toShort()
            }
            offset += len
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
        Thread.sleep((durationsMs.sum() + 60).toLong())
        track.release()
    }
}

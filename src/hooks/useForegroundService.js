import { useEffect, useRef, useState, useCallback } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { ForegroundService } from '@capawesome-team/capacitor-android-foreground-service';

const BatteryOptimization = registerPlugin('BatteryOptimization');

/**
 * useForegroundService
 * 
 * Ensures continuous, uninterrupted wire execution in Android background:
 * 1. Starts Android Foreground Service (sticky, high-priority notification with WAKE_LOCK).
 * 2. Works seamlessly when the phone screen is locked or asleep.
 * 3. Manages battery optimization exemptions (Doze mode bypass).
 */
export function useForegroundService(isArmed) {
  const wakeLockRef = useRef(null);
  const [isBatteryIgnored, setIsBatteryIgnored] = useState(true);
  const [isServiceRunning, setIsServiceRunning] = useState(false);

  // Check battery optimization status on native Android
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const checkBattery = async () => {
      try {
        const res = await BatteryOptimization.isIgnoringBatteryOptimizations();
        if (typeof res?.isIgnoring === 'boolean') {
          setIsBatteryIgnored(res.isIgnoring);
        }
      } catch {
        // Fallback: assume true if plugin call not available
        setIsBatteryIgnored(true);
      }
    };

    checkBattery();
  }, []);

  const requestBatteryExemption = useCallback(async () => {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await BatteryOptimization.requestIgnoreBatteryOptimizations();
      // Recheck after user action
      setTimeout(async () => {
        try {
          const res = await BatteryOptimization.isIgnoringBatteryOptimizations();
          if (typeof res?.isIgnoring === 'boolean') {
            setIsBatteryIgnored(res.isIgnoring);
          }
        } catch {}
      }, 1500);
    } catch (err) {
      console.warn('Battery optimization request failed:', err);
    }
  }, []);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let isMounted = true;

    const manageService = async () => {
      try {
        if (isArmed) {
          // 1. Check and request notification permissions on Android 13+
          try {
            const perm = await ForegroundService.checkPermissions();
            if (perm.display !== 'granted') {
              await ForegroundService.requestPermissions();
            }
          } catch {}

          // 2. Start native foreground service (creates persistent sticky notification & CPU partial wake lock)
          await ForegroundService.startForegroundService({
            id: 7007,
            title: '⚡ Nexus Flow Wire Sniper Active',
            body: '🔒 Sniping 24/7 in background — Works when phone is locked',
            smallIcon: 'ic_launcher',
            silent: true
          });

          if (isMounted) setIsServiceRunning(true);

          // 3. Acquire screen wakeLock while screen is on if supported
          if ('wakeLock' in navigator && !wakeLockRef.current) {
            try {
              wakeLockRef.current = await navigator.wakeLock.request('screen');
            } catch {}
          }
        } else {
          // Stop service when engine is disarmed
          await ForegroundService.stopForegroundService();
          if (isMounted) setIsServiceRunning(false);

          if (wakeLockRef.current) {
            await wakeLockRef.current.release();
            wakeLockRef.current = null;
          }
        }
      } catch (err) {
        console.warn('ForegroundService operation failed:', err);
      }
    };

    manageService();

    return () => {
      isMounted = false;
      if (Capacitor.isNativePlatform()) {
        ForegroundService.stopForegroundService().catch(() => {});
        if (wakeLockRef.current) {
          wakeLockRef.current.release().catch(() => {});
          wakeLockRef.current = null;
        }
      }
    };
  }, [isArmed]);

  return {
    isBatteryIgnored,
    isServiceRunning,
    requestBatteryExemption
  };
}

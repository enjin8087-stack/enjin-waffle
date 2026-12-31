import React, { useState } from 'react';
import { Terminal } from './components/Terminal';
import { AndroidUssmClient } from './components/AndroidUssmClient';
import { getPartitionItem, setPartitionItem } from './utils/partitionStorage';
import './styles/terminal.css';
import './styles/androidClient.css';

export default function App() {
  const [viewMode, setViewMode] = useState(() => {
    // 1. Check URL query params for explicit diagnostic override (?view=diagnostic | ?mode=ussm | ?view=ussm | ?mode=diagnostic)
    if (typeof window !== 'undefined' && window.location) {
      const params = new URLSearchParams(window.location.search);
      const urlView = (params.get('view') || params.get('mode') || '').toLowerCase();
      if (urlView === 'diagnostic' || urlView === 'ussm' || urlView === 'diag') {
        return 'diagnostic';
      }
      if (urlView === 'terminal' || urlView === 'desktop' || urlView === 'mobile') {
        return 'terminal';
      }
    }

    // 2. Check saved user preference in partition storage if explicitly set to diagnostic
    try {
      const saved = getPartitionItem('preferred_view_mode');
      if (saved === 'diagnostic') return 'diagnostic';
      if (saved === 'terminal') return 'terminal';
    } catch {}

    // 3. Primary default for Android native Capacitor APK, mobile browsers, and desktop:
    // Production Mobile Trading Terminal interface (Terminal.jsx)
    return 'terminal';
  });

  const handleSwitchToTerminal = () => {
    setViewMode('terminal');
    try {
      setPartitionItem('preferred_view_mode', 'terminal');
    } catch {}
  };

  const handleSwitchToDiagnostic = () => {
    setViewMode('diagnostic');
    try {
      setPartitionItem('preferred_view_mode', 'diagnostic');
    } catch {}
  };

  // Low-level technical diagnostic view (JA4 profile, cipher specs, radial gauge, ASIR metrics)
  // is hidden from primary mobile screen and rendered ONLY when explicitly requested via URL query param
  if (viewMode === 'diagnostic') {
    return <AndroidUssmClient onSwitchToDesktop={handleSwitchToTerminal} />;
  }

  // Primary mobile trading terminal interface
  return <Terminal onSwitchToAndroid={handleSwitchToDiagnostic} />;
}


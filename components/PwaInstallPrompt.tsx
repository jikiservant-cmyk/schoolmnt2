'use client';

import React, { useState, useEffect } from 'react';
import { Download, X, Smartphone, Check, Share2 } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

export default function PwaInstallPrompt() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstallable, setIsInstallable] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);
  const [showIOSHelp, setShowIOSHelp] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true;
    setIsStandalone(standalone);
    if (standalone) return;

    // respect snooze — non-blocking: 7 days
    const snoozeUntil = Number(localStorage.getItem('smartskoolz_install_snooze_until') || '0');
    if (snoozeUntil && Date.now() < snoozeUntil) {
      setDismissed(true);
      return;
    }

    const ua = window.navigator.userAgent;
    const ios =
      /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === 'MacIntel' && (navigator as any).maxTouchPoints > 1);
    setIsIOS(ios);

    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      setIsInstallable(true);
    };

    const onAppInstalled = () => {
      setInstalled(true);
      setIsInstallable(false);
      setDeferredPrompt(null);
      localStorage.removeItem('smartskoolz_install_snooze_until');
      setTimeout(() => setInstalled(false), 4000);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);

    // iOS has no beforeinstallprompt — still allow gentle prompt
    let iosTimer: ReturnType<typeof setTimeout> | null = null;
    if (ios) {
      iosTimer = setTimeout(() => setIsInstallable(true), 1200);
    }

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      if (iosTimer) clearTimeout(iosTimer);
    };
  }, []);

  const handleInstall = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setInstalled(true);
        setIsInstallable(false);
      }
      setDeferredPrompt(null);
      return;
    }
    // iOS fallback — show help
    setShowIOSHelp((v) => !v);
  };

  const handleDismiss = () => {
    setDismissed(true);
    // gentle snooze 7 days, no blocking
    localStorage.setItem('smartskoolz_install_snooze_until', String(Date.now() + 7 * 24 * 60 * 60 * 1000));
  };

  if (isStandalone) return null;
  if (dismissed) return null;
  if (!isInstallable) return null;

  return (
    <>
      {/* Non-blocking bottom prompt — never covers the app */}
      <div className="fixed bottom-4 inset-x-4 sm:inset-x-auto sm:right-4 sm:max-w-sm z-50 animate-fade-in pointer-events-auto">
        <div className="bg-[#171719] text-white rounded-[14px] shadow-2xl border border-white/10 overflow-hidden">
          <div className="p-3.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-[10px] bg-white p-1.5 grid place-items-center shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/icon-192x192.png" alt="SmartSkoolz" className="w-full h-full object-contain rounded-[6px]" />
              </div>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold leading-none">Install SmartSkoolz?</div>
                <div className="text-[11px] text-white/60 leading-tight mt-1">Add to home screen — works offline, fast launch.</div>
              </div>
            </div>
            <button
              onClick={handleDismiss}
              aria-label="Dismiss"
              className="w-7 h-7 rounded-full bg-white/10 hover:bg-white/15 grid place-items-center text-white/70 shrink-0 transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-3.5 pb-3.5 flex items-center gap-2">
            <button
              onClick={handleInstall}
              className="flex-1 h-9 bg-[#007aff] hover:bg-[#0062cc] text-white rounded-[10px] text-[13px] font-semibold flex items-center justify-center gap-1.5 transition"
            >
              <Download className="w-4 h-4" />
              {isIOS && !deferredPrompt ? 'How to install' : 'Install'}
            </button>
            <button
              onClick={handleDismiss}
              className="h-9 px-4 bg-white text-[#171719] hover:bg-zinc-100 rounded-[10px] text-[13px] font-semibold transition"
            >
              Not now
            </button>
          </div>

          {showIOSHelp && (
            <div className="mx-3 mb-3 bg-[#fffbe6] border border-[#fde68a] rounded-[10px] p-3">
              <div className="text-[11px] font-bold text-[#92400e] flex items-center gap-1.5">
                <Share2 className="w-3.5 h-3.5" /> On iPhone/iPad:
              </div>
              <ol className="mt-1.5 text-[11px] leading-relaxed text-[#78350f] list-decimal list-inside space-y-1">
                <li>
                  Tap <span className="font-semibold inline-flex items-center gap-1 px-1 py-0.5 bg-white border rounded"><Share2 className="w-3 h-3" /> Share</span> in Safari
                </li>
                <li>Tap <span className="font-semibold">Add to Home Screen</span></li>
                <li>Open the new SmartSkoolz icon</li>
              </ol>
            </div>
          )}

          {isIOS && !showIOSHelp && (
            <div className="px-3.5 pb-2.5 text-[10.5px] text-white/50 flex items-center gap-1.5">
              <Smartphone className="w-3.5 h-3.5" /> iOS: Safari → Share → Add to Home Screen
            </div>
          )}
        </div>
      </div>

      {installed && (
        <div className="fixed bottom-4 right-4 z-50 max-w-sm w-[calc(100%-2rem)] sm:w-full animate-fade-in">
          <div className="bg-[#171719] text-white p-3.5 rounded-[14px] shadow-2xl border border-[#30b357]/30 flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-[#30b357] grid place-items-center shrink-0">
              <Check className="w-4 h-4" />
            </div>
            <div className="text-xs font-medium">Installed — open from your home screen!</div>
          </div>
        </div>
      )}
    </>
  );
}

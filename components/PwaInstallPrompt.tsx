'use client';

import React, { useState, useEffect } from 'react';
import { Download, X, Smartphone, Check, Maximize, Monitor, Share2, MoreVertical } from 'lucide-react';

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
  const [installedSuccessfully, setInstalledSuccessfully] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [showStrictGate, setShowStrictGate] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);

  useEffect(() => {
    const standaloneMode =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true;

    setIsStandalone(standaloneMode);
    if (standaloneMode) return;

    const ua = window.navigator.userAgent;
    const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && (navigator as any).maxTouchPoints > 1);
    setIsIOS(ios);

    // Strict gate: show full-screen install gate on every visit until installed
    // Only respect a short 24h snooze (localStorage), not sessionStorage forever
    const snoozeUntil = Number(localStorage.getItem('smartskoolz_install_snooze_until') || '0');
    const shouldShowGate = !snoozeUntil || Date.now() > snoozeUntil;

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      setIsInstallable(true);
      if (shouldShowGate) setShowStrictGate(true);
    };

    const handleAppInstalled = () => {
      setIsInstallable(false);
      setShowStrictGate(false);
      setInstalledSuccessfully(true);
      localStorage.removeItem('smartskoolz_install_snooze_until');
      setTimeout(() => setInstalledSuccessfully(false), 4000);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    // For iOS / browsers without beforeinstallprompt: show gate after short delay
    let timer: any = null;
    if (shouldShowGate) {
      timer = setTimeout(() => {
        if (!standaloneMode) setShowStrictGate(true);
        // Also mark as installable for banner fallback
        if (ios) setIsInstallable(true);
      }, 1200);
    }

    // Fallback: if no beforeinstallprompt fires within 2.5s (desktop), still show gate for strict fullscreen enforcement
    const fallbackTimer = setTimeout(() => {
      if (shouldShowGate && !standaloneMode && !isIOS) {
        // If we haven't become standalone and no prompt yet, still nudge
        setShowStrictGate((prev) => prev || true);
        setIsInstallable((prev) => prev || true);
      }
    }, 2500);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      if (timer) clearTimeout(timer);
      clearTimeout(fallbackTimer);
    };
  }, []);

  const handleInstallClick = async () => {
    if (!deferredPrompt) {
      // iOS/manual: just keep gate open with instructions
      return;
    }
    deferredPrompt.prompt();
    const choiceResult = await deferredPrompt.userChoice;
    if (choiceResult.outcome === 'accepted') {
      setIsInstallable(false);
      setShowStrictGate(false);
      setInstalledSuccessfully(true);
    }
    setDeferredPrompt(null);
  };

  const handleDismiss = () => {
    setDismissed(true);
    // Strict: only snooze, not forever dismiss
    localStorage.setItem('smartskoolz_install_snooze_until', String(Date.now() + 24 * 60 * 60 * 1000));
    setShowStrictGate(false);
    // keep banner state for toast path
    sessionStorage.setItem('smartskoolz_pwa_prompt_dismissed', 'true');
  };

  const handleContinueInBrowser = () => {
    // Strict gate: allow continue but warn fullscreen requires install, enable browser fullscreen API as fallback
    try {
      if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } catch {}
    handleDismiss();
  };

  if (isStandalone) return null;
  if (dismissed && !showStrictGate) {
    // Still allow toast banner if installable but gate snoozed
    if (!isInstallable) return null;
  }

  return (
    <>
      {/* STRICT FULL-SCREEN INSTALL GATE — blocks until installed for fullscreen mode */}
      {showStrictGate && !isStandalone && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-[#0b0e14]/85 backdrop-blur-[6px]" onClick={handleDismiss} />
          <div className="relative w-full max-w-[480px] bg-white rounded-[20px] shadow-2xl border border-[#e7e7ea] overflow-hidden animate-fade-in">
            <div className="bg-gradient-to-br from-[#0b0e14] via-[#111827] to-[#0b0e14] p-6 text-white relative overflow-hidden">
              <div className="absolute top-0 right-0 w-40 h-40 bg-[#007aff]/20 blur-[40px] rounded-full pointer-events-none" />
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-[12px] bg-white p-1.5 shadow-lg grid place-items-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/icon-192x192.png" alt="SmartSkoolz" className="w-full h-full object-contain rounded-[7px]" />
                  </div>
                  <div>
                    <div className="text-sm font-bold tracking-tight">SmartSkoolz</div>
                    <div className="text-[10px] font-mono uppercase tracking-widest text-white/60">Attendance Portal</div>
                  </div>
                </div>
                <button onClick={handleDismiss} className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 grid place-items-center text-white/70 hover:text-white transition">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <h2 className="mt-5 text-[18px] font-bold leading-tight flex items-center gap-2">
                <Maximize className="w-5 h-5 text-[#00c6ff]" /> Install for Full-Screen Mode
              </h2>
              <p className="mt-1.5 text-xs leading-relaxed text-white/70">
                This application <span className="text-white font-semibold">must be installed</span> to run in full-screen. Installing gives you a native app experience, offline cache, and a dedicated home-screen icon.
              </p>
            </div>

            <div className="p-5 space-y-4">
              <div className="grid grid-cols-3 gap-2">
                <div className="bg-[#f7f7f9] border border-[#e7e7ea] rounded-[12px] p-3 text-center">
                  <Monitor className="w-5 h-5 mx-auto text-[#007aff]" />
                  <div className="text-[11px] font-semibold text-[#171719] mt-1">Full Screen</div>
                  <div className="text-[10px] text-[#85858a]">No browser bars</div>
                </div>
                <div className="bg-[#f7f7f9] border border-[#e7e7ea] rounded-[12px] p-3 text-center">
                  <Smartphone className="w-5 h-5 mx-auto text-[#30b357]" />
                  <div className="text-[11px] font-semibold text-[#171719] mt-1">Home Screen</div>
                  <div className="text-[10px] text-[#85858a]">One-tap launch</div>
                </div>
                <div className="bg-[#f7f7f9] border border-[#e7e7ea] rounded-[12px] p-3 text-center">
                  <Download className="w-5 h-5 mx-auto text-[#007aff]" />
                  <div className="text-[11px] font-semibold text-[#171719] mt-1">Offline</div>
                  <div className="text-[10px] text-[#85858a]">Works offline</div>
                </div>
              </div>

              {isIOS ? (
                <div className="bg-[#fffbe6] border border-[#fde68a] rounded-[12px] p-3 space-y-2">
                  <div className="text-xs font-bold text-[#92400e] flex items-center gap-1.5"><Share2 className="w-3.5 h-3.5" /> Install on iPhone/iPad:</div>
                  <ol className="text-[11px] leading-relaxed text-[#78350f] list-decimal list-inside space-y-1">
                    <li>Tap <span className="font-semibold inline-flex items-center gap-1 px-1 py-0.5 bg-white border rounded"><Share2 className="w-3 h-3" /> Share</span> in Safari</li>
                    <li>Choose <span className="font-semibold">Add to Home Screen</span> <span className="inline-flex items-center gap-1"><MoreVertical className="w-3 h-3" /> → Add</span></li>
                    <li>Open the new <span className="font-semibold">SmartSkoolz</span> icon — it runs full-screen</li>
                  </ol>
                  <div className="text-[10px] text-[#92400e]/70">iOS does not support automatic install prompt — use the steps above. This gate will re-appear after 24h until installed.</div>
                </div>
              ) : deferredPrompt ? (
                <div className="space-y-2">
                  <button onClick={handleInstallClick} className="w-full h-11 bg-[#007aff] hover:bg-[#0062cc] text-white rounded-[12px] text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition">
                    <Download className="w-4 h-4" /> Install Now — Enable Full Screen
                  </button>
                  <div className="text-[10px] text-center text-[#85858a]">You’ll get a system install dialog. After installing, launch from your home screen.</div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="bg-[#edf5ff] border border-[#bfdbfe] rounded-[10px] p-3 text-xs leading-relaxed text-[#1e40af]">
                    <span className="font-semibold">Almost ready:</span> On Android/Chrome tap the browser menu <span className="font-mono bg-white px-1 py-0.5 rounded border">⋮</span> → <span className="font-semibold">Install app</span> or <span className="font-semibold">Add to Home screen</span>. On Desktop Chrome/Edge look for <span className="font-semibold">Install</span> in the address bar.
                  </div>
                  <button onClick={handleInstallClick} className="w-full h-11 bg-[#007aff] hover:bg-[#0062cc] text-white rounded-[12px] text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition opacity-60 cursor-not-allowed" disabled>
                    <Download className="w-4 h-4" /> Waiting for install prompt...
                  </button>
                </div>
              )}

              <div className="flex items-center gap-2">
                <div className="h-px flex-1 bg-[#f1f1f4]" />
                <span className="text-[10px] font-mono uppercase tracking-widest text-[#929297]">or</span>
                <div className="h-px flex-1 bg-[#f1f1f4]" />
              </div>

              <button onClick={handleContinueInBrowser} className="w-full h-10 bg-white hover:bg-[#f7f7f9] border border-[#e1e1e5] rounded-[10px] text-xs font-semibold text-[#171719] transition">
                Continue in browser (fullscreen limited)
              </button>
              <div className="text-[10px] text-center text-[#929297]">You’ll be asked again in 24h until you install. Full-screen is only available in the installed app.</div>
            </div>
          </div>
        </div>
      )}

      {/* Fallback toast when gate snoozed but still installable */}
      {!showStrictGate && isInstallable && (
        <div className="fixed bottom-4 right-4 z-50 max-w-sm w-full animate-bounce-short">
          <div className="bg-[#171719] text-white p-3.5 rounded-[14px] shadow-2xl border border-white/10 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-[10px] bg-[#007aff] text-white grid place-items-center shrink-0 shadow-sm">
                <Smartphone className="w-5 h-5" />
              </div>
              <div>
                <div className="text-xs font-semibold text-white">Install SmartSkoolz App</div>
                <div className="text-[10.5px] text-white/70">Full-screen • Offline • Faster</div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button type="button" onClick={() => setShowStrictGate(true)} className="px-3 py-1.5 bg-[#007aff] hover:bg-[#0062cc] text-white text-xs font-semibold rounded-[8px] flex items-center gap-1 transition shadow-xs cursor-pointer">
                <Download className="w-3.5 h-3.5" />
                <span>Install</span>
              </button>
              <button type="button" onClick={handleDismiss} className="w-7 h-7 rounded-[7px] text-white/60 hover:text-white hover:bg-white/10 grid place-items-center transition cursor-pointer" title="Dismiss">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {installedSuccessfully && (
        <div className="fixed bottom-4 right-4 z-50 max-w-sm w-full animate-fade-in">
          <div className="bg-[#171719] text-white p-3.5 rounded-[14px] shadow-2xl border border-[#30b357]/30 flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-[#30b357] text-white grid place-items-center shrink-0">
              <Check className="w-4 h-4" />
            </div>
            <div className="text-xs font-medium">SmartSkoolz installed — launch from home screen for full-screen!</div>
          </div>
        </div>
      )}
    </>
  );
}

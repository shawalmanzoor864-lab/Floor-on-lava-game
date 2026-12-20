import { Download, X } from 'lucide-react';
import React, { useState } from 'react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  compact?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ compact = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className={`inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 rounded-xl font-medium transition-colors active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
          compact
            ? 'min-h-[40px] px-3 text-xs bg-white/15 hover:bg-white/25 text-white border border-white/20'
            : 'min-h-[44px] px-4 text-sm bg-white/12 hover:bg-white/20 text-white border border-white/25'
        }`}
      >
        <Download className="w-4 h-4 shrink-0" />
        <span>Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className={`inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 rounded-xl font-medium transition-colors active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
            compact
              ? 'min-h-[40px] px-3 text-xs bg-white/15 hover:bg-white/25 text-white border border-white/20'
              : 'min-h-[44px] px-4 text-sm bg-white/12 hover:bg-white/20 text-white border border-white/25'
          }`}
        >
          <Download className="w-4 h-4 shrink-0" />
          <span>Install</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
            <div className="w-full max-w-sm rounded-2xl bg-[#111827] border border-white/15 p-5 shadow-2xl text-slate-100">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold">Add to Home Screen</h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  aria-label="Close install instructions"
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-white/10"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <ol className="mt-3 space-y-2 text-sm text-slate-300 list-decimal list-inside">
                <li>Tap the Share icon in Safari.</li>
                <li>Scroll down and choose Add to Home Screen.</li>
                <li>Open Lava Grid from your home screen for full-screen AR play.</li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-5 w-full min-h-[44px] rounded-xl bg-white text-slate-950 font-semibold text-sm hover:bg-slate-200 transition-colors"
              >
                Got it
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

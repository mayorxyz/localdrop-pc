import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, X } from 'lucide-react';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanned: (rawText: string) => Promise<void>;
}

export function QrScannerModal({ open, onClose, onScanned }: QrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const handledRef = useRef(false);

  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    if (!open) return;
    handledRef.current = false;
    setError(null);
    setConnecting(false);

    let active = true;
    let rafId = 0;

    function stopStream() {
      if (rafId) cancelAnimationFrame(rafId);
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop();
        }
        streamRef.current = null;
      }
    }

    async function startCamera() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('No camera is available on this device.');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
        }
        scanFrame();
      } catch (err) {
        if (!active) return;
        const msg =
          err instanceof Error && err.name === 'NotAllowedError'
            ? 'Camera permission was denied. Allow camera access to scan a QR code.'
            : 'No camera found or camera is in use by another app.';
        setError(msg);
      }
    }

    function scanFrame() {
      if (!active || handledRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'dontInvert',
          });
          if (code?.data) {
            handledRef.current = true;
            setConnecting(true);
            setError(null);
            stopStream();
            void onScanned(code.data)
              .then(() => {
                if (active) onClose();
              })
              .catch((err) => {
                if (!active) return;
                setConnecting(false);
                handledRef.current = false;
                setError(
                  err instanceof Error ? err.message : 'Unable to connect using this QR code.'
                );
              });
            return;
          }
        }
      }
      rafId = requestAnimationFrame(scanFrame);
    }

    void startCamera();

    return () => {
      active = false;
      stopStream();
    };
  }, [open, onClose, onScanned]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-[24px] bg-card p-4 sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="qr-scanner-title"
              className="truncate text-[20px] font-medium tracking-[-0.01em] text-ink sm:text-[22px]"
            >
              Scan QR code
            </h2>
            <p className="mt-1 text-[13px] text-muted-text">
              Point your camera at the other device’s localdrop QR code.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close QR scanner"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink transition-colors duration-150 hover:bg-bg"
          >
            <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <div className="relative mx-auto aspect-square w-full max-h-[45vh] overflow-hidden rounded-[20px] bg-[#161616]">
            <video
              ref={videoRef}
              playsInline
              muted
              className="h-full w-full object-cover"
            />
            <canvas ref={canvasRef} className="hidden" aria-hidden="true" />
            <div className="pointer-events-none absolute inset-10 rounded-[16px] border-2 border-accent" />
            {connecting && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 text-white">
                <Camera className="h-6 w-6" strokeWidth={1.5} aria-hidden="true" />
                <span className="text-[14px]">Connecting to device…</span>
              </div>
            )}
          </div>

          {error && (
            <p role="alert" className="mt-3 text-[13px] text-error">
              {error}
            </p>
          )}
        </div>

        <div className="mt-4 flex shrink-0 justify-end">
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-full border border-line px-5 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

'use client';

import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Award, Camera, ImageIcon, Info, Lightbulb, QrCode, ShieldCheck, Sparkles, TrendingDown, TrendingUp, Minus, X } from 'lucide-react';
import { insightsAPI, trustScoreAPI } from '@/lib/api';

const ASPECT_LABELS: Record<string, string> = {
  price: 'Price',
  quality: 'Quality',
  behavior: 'Behaviour',
  service: 'Service',
};

function barColor(v: number) {
  return v >= 75 ? 'bg-emerald-500' : v >= 55 ? 'bg-amber-500' : 'bg-red-500';
}

// ------------------------------------------------------------------
// Badges
// ------------------------------------------------------------------

export function TrustBadges({ badges, max }: { badges?: string[] | null; max?: number }) {
  if (!badges || badges.length === 0) return null;
  const shown = max ? badges.slice(0, max) : badges;
  return (
    <div className="flex flex-wrap gap-1.5">
      {shown.map((b) => (
        <Badge key={b} variant="outline" className="gap-1 border-emerald-300 bg-emerald-50 text-emerald-800 text-[11px]">
          <Award className="h-3 w-3" />
          {b}
        </Badge>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------
// Public trust panel (shop detail page)
// ------------------------------------------------------------------

interface TrustPanelData {
  trustScore: {
    score: number;
    lowerBound?: number | null;
    upperBound?: number | null;
    confidence?: number;
    totalReviews: number;
    trend?: string;
    badges?: string[];
    aspectScores?: Record<string, number> | null;
    qrVerifiedShare?: number | null;
  };
  history: Array<{ score: number; calculatedAt: string; lowerBound?: number | null; upperBound?: number | null }>;
  explanation: string[];
}

export function TrustInsightsPanel({ shopId }: { shopId: string }) {
  const [data, setData] = useState<TrustPanelData | null>(null);
  const [summary, setSummary] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [ts, ins] = await Promise.all([trustScoreAPI.get(shopId), insightsAPI.shop(shopId)]);
        if (cancelled) return;
        if (ts?.success) setData(ts);
        if (ins?.success) setSummary(ins.summary);
      } catch (e) {
        console.error('Failed to load trust insights', e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shopId]);

  if (!data) return null;
  const t = data.trustScore;
  const aspects = t.aspectScores || null;
  const chart = data.history.map((h) => ({
    date: new Date(h.calculatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
    score: Math.round(h.score * 10) / 10,
  }));
  const trendIcon =
    t.trend === 'up' ? <TrendingUp className="h-4 w-4 text-emerald-600" /> : t.trend === 'down' ? <TrendingDown className="h-4 w-4 text-red-600" /> : <Minus className="h-4 w-4 text-slate-400" />;

  return (
    <Card className="border-0 shadow-md">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-lg">
          <ShieldCheck className="h-5 w-5 text-emerald-600" /> Trust breakdown
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-4xl font-bold text-slate-900">{t.score.toFixed(0)}</span>
              {t.lowerBound != null && t.upperBound != null && (
                <span className="text-sm text-slate-500">
                  ({t.lowerBound.toFixed(0)}–{t.upperBound.toFixed(0)})
                </span>
              )}
              {trendIcon}
            </div>
            <p className="text-xs text-slate-500">
              {t.totalReviews} verified review{t.totalReviews === 1 ? '' : 's'}
              {typeof t.qrVerifiedShare === 'number' && t.qrVerifiedShare > 0 ? ` • ${Math.round(t.qrVerifiedShare * 100)}% QR-verified` : ''}
            </p>
          </div>
          {typeof t.confidence === 'number' && (
            <div className="min-w-[160px] flex-1">
              <div className="mb-1 flex justify-between text-xs text-slate-500">
                <span>Confidence</span>
                <span>{Math.round(t.confidence * 100)}%</span>
              </div>
              <Progress value={t.confidence * 100} className="h-2" />
            </div>
          )}
        </div>

        <TrustBadges badges={t.badges} />

        {summary && (
          <div className="flex gap-2 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
            <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-violet-600" />
            <p>{summary}</p>
          </div>
        )}

        {aspects && (
          <div className="grid gap-3 sm:grid-cols-2">
            {Object.entries(aspects).map(([k, v]) => (
              <div key={k}>
                <div className="mb-1 flex justify-between text-sm">
                  <span className="text-slate-600">{ASPECT_LABELS[k] ?? k}</span>
                  <span className="font-medium">{v.toFixed(0)}/100</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                  <div className={`h-full ${barColor(v)}`} style={{ width: `${Math.max(2, Math.min(100, v))}%` }} />
                </div>
              </div>
            ))}
          </div>
        )}

        {chart.length >= 2 && (
          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">Trust score over time</p>
            <div className="h-36 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chart} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="date" tick={{ fontSize: 10 }} />
                  <YAxis domain={[0, 100]} tick={{ fontSize: 10 }} />
                  <Tooltip />
                  <Area type="monotone" dataKey="score" stroke="#0f172a" fill="#cbd5e1" strokeWidth={2} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}

        {data.explanation?.length > 0 && (
          <ul className="space-y-1 text-xs text-slate-500">
            {data.explanation.map((line, i) => (
              <li key={i} className="flex gap-1.5">
                <Info className="mt-0.5 h-3 w-3 shrink-0" />
                {line}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------
// Shopkeeper insights
// ------------------------------------------------------------------

interface InsightsData {
  window: { recentReviews: number; previousReviews: number };
  aspectChanges: Array<{ aspect: string; current: number | null; previous: number | null; changePct: number | null }>;
  complaints: { total: number; byCategory: Record<string, number>; highUrgency: number };
  integrity: { suspicious: number; mismatched: number; qrVerifiedShare: number };
  messages: string[];
}

export function ShopkeeperInsightsPanel({ token }: { token: string }) {
  const [data, setData] = useState<InsightsData | null>(null);

  useEffect(() => {
    insightsAPI
      .mine(token)
      .then((r) => r?.success && setData(r))
      .catch(() => {});
  }, [token]);

  if (!data) return null;

  return (
    <Card className="border-0 shadow-md">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-lg">
          <Lightbulb className="h-5 w-5 text-amber-500" /> Smart insights (last 30 days)
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.messages.length === 0 ? (
          <p className="text-sm text-slate-500">Not enough recent reviews to show changes yet. Keep handing out QR-signed bills!</p>
        ) : (
          <ul className="space-y-1.5 text-sm text-slate-700">
            {data.messages.map((m, i) => (
              <li key={i} className="flex gap-2">
                <span className="text-amber-500">•</span>
                {m}
              </li>
            ))}
          </ul>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {data.aspectChanges.map((c) => (
            <div key={c.aspect} className="rounded-lg bg-slate-50 p-3">
              <p className="text-xs text-slate-500">{ASPECT_LABELS[c.aspect] ?? c.aspect}</p>
              <p className="text-lg font-semibold">{c.current !== null ? c.current.toFixed(1) : '–'}</p>
              {c.changePct !== null && (
                <p className={`text-xs ${c.changePct >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                  {c.changePct >= 0 ? '▲' : '▼'} {Math.abs(c.changePct).toFixed(0)}%
                </p>
              )}
            </div>
          ))}
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant="outline">QR-verified: {Math.round(data.integrity.qrVerifiedShare * 100)}%</Badge>
          <Badge variant="outline">Complaints: {data.complaints.total}</Badge>
          {data.complaints.highUrgency > 0 && <Badge className="bg-red-100 text-red-700">High urgency: {data.complaints.highUrgency}</Badge>}
          {data.integrity.suspicious > 0 && <Badge className="bg-amber-100 text-amber-800">Flagged suspicious: {data.integrity.suspicious}</Badge>}
        </div>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------
// QR display for a generated bill (shopkeeper side)
// ------------------------------------------------------------------

export function SignedBillQr({ url, size = 180 }: { url: string; size?: number }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: size * 2 })
      .then(setSrc)
      .catch(() => setSrc(''));
  }, [url, size]);
  if (!src) return null;
  return (
    <div className="flex flex-col items-center gap-1">
      <img src={src} alt="Signed bill QR" width={size} height={size} className="rounded-lg border bg-white p-1" />
      <p className="flex items-center gap-1 text-xs text-slate-500">
        <QrCode className="h-3 w-3" /> Digitally signed — customer scans to verify
      </p>
    </div>
  );
}

// ------------------------------------------------------------------
// QR scanner (camera + photo + paste). Used by the customer to verify a signed bill.
// ------------------------------------------------------------------

export function QrScanner({ onToken, disabled }: { onToken: (rawValue: string) => void; disabled?: boolean }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');
  const [pasted, setPasted] = useState('');

  const stop = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setScanning(false);
  };

  useEffect(() => stop, []);

  const start = async () => {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setScanning(true);
      // wait for <video> to mount
      requestAnimationFrame(async () => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => {});
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const tick = () => {
          if (!videoRef.current || !ctx) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
            if (code?.data) {
              stop();
              onToken(code.data);
              return;
            }
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        tick();
      });
    } catch {
      setError('Camera not available. Upload a photo of the QR or paste the link below.');
      stop();
    }
  };

  const onFile = async (file?: File | null) => {
    if (!file) return;
    setError('');
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bitmap, 0, 0);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(img.data, img.width, img.height);
    if (code?.data) onToken(code.data);
    else setError('No QR code found in that image. Try a closer, brighter photo.');
  };

  return (
    <div className="space-y-3">
      {scanning ? (
        <div className="relative overflow-hidden rounded-xl bg-black">
          <video ref={videoRef} className="mx-auto max-h-72 w-full object-cover" playsInline muted />
          <Button size="sm" variant="secondary" className="absolute right-2 top-2" onClick={stop}>
            <X className="mr-1 h-4 w-4" /> Close
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={start} disabled={disabled}>
            <Camera className="mr-2 h-4 w-4" /> Scan with camera
          </Button>
          <label>
            <input type="file" accept="image/*" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} disabled={disabled} />
            <span className="inline-flex h-9 cursor-pointer items-center rounded-md border bg-white px-4 text-sm font-medium shadow-xs hover:bg-slate-50">
              <ImageIcon className="mr-2 h-4 w-4" /> Upload QR photo
            </span>
          </label>
        </div>
      )}
      <div className="flex gap-2">
        <Input placeholder="…or paste the QR link / code" value={pasted} onChange={(e) => setPasted(e.target.value)} disabled={disabled} />
        <Button type="button" onClick={() => pasted.trim() && onToken(pasted.trim())} disabled={disabled || !pasted.trim()}>
          Verify
        </Button>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}

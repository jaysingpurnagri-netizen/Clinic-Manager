import React, { useEffect, useRef, useState } from 'react';
import { PenTool, Upload, Eraser, Trash2 } from 'lucide-react';
import { translations } from '../i18n/translations';
import { isValidLogoDataUrl } from '../utils/clinicLogic';

export default function SignaturePadField({
  lang,
  value = '',
  onChange,
  api,
  onError,
  compact = false,
  idPrefix = 'sig',
}) {
  const t = translations[lang] || translations.en;
  const canvasRef = useRef(null);
  const drawingRef = useRef(false);
  const hasStrokeRef = useRef(false);
  const [hasStroke, setHasStroke] = useState(false);

  useEffect(() => {
    if (!value) {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
      hasStrokeRef.current = false;
      setHasStroke(false);
    }
  }, [value]);

  const getCanvasCoords = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width ? canvas.width / rect.width : 1;
    const scaleY = rect.height ? canvas.height / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.setPointerCapture?.(e.pointerId);
    const { x, y } = getCanvasCoords(e);
    drawingRef.current = true;
    hasStrokeRef.current = true;
    setHasStroke(true);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 0.01, y + 0.01);
    ctx.stroke();
  };

  const handlePointerMove = (e) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    const { x, y } = getCanvasCoords(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const finishStroke = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasStrokeRef.current) {
      const dataUrl = canvas.toDataURL('image/png');
      if (isValidLogoDataUrl(dataUrl)) {
        onChange?.(dataUrl);
      }
    }
  };

  const handleClear = () => {
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
    hasStrokeRef.current = false;
    setHasStroke(false);
    onChange?.('');
  };

  const handleUploadFile = async (e) => {
    if (api?.isElectron && !e?.target?.files) {
      const res = await api.uploadLogo();
      if (res?.ok && res.dataUrl && isValidLogoDataUrl(res.dataUrl)) {
        onChange?.(res.dataUrl);
      } else if (res && !res.canceled) {
        onError?.(t.invalidSignatureError);
      }
      return;
    }
    const file = e?.target?.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
      onError?.(t.invalidSignatureError);
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && isValidLogoDataUrl(reader.result)) {
        onChange?.(reader.result);
      } else {
        onError?.(t.invalidSignatureError);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200">
          <PenTool className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
          <span>{t.doctorSignatureLabel}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {api?.isElectron ? (
            <button
              type="button"
              onClick={() => handleUploadFile()}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <Upload className="w-3 h-3" />
              <span>{t.uploadSignatureBtn}</span>
            </button>
          ) : (
            <label
              htmlFor={`${idPrefix}-upload-input`}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-3 h-3" />
              <span>{t.uploadSignatureBtn}</span>
              <input
                id={`${idPrefix}-upload-input`}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={handleUploadFile}
              />
            </label>
          )}
          {(hasStroke || value) && (
            <button
              type="button"
              onClick={handleClear}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 whitespace-nowrap"
            >
              {value ? <Trash2 className="w-3 h-3" /> : <Eraser className="w-3 h-3" />}
              <span>{value ? t.removeSignatureBtn : t.clearSignaturePadBtn}</span>
            </button>
          )}
        </div>
      </div>

      <p className="text-[11px] text-slate-500 dark:text-slate-400">{t.doctorSignatureHint}</p>

      <div className={`grid grid-cols-1 ${compact ? 'sm:grid-cols-12' : 'sm:grid-cols-12'} gap-3 items-stretch`}>
        <div className="sm:col-span-7">
          <canvas
            ref={canvasRef}
            width={360}
            height={100}
            data-testid="signature-pad-canvas"
            aria-label={t.doctorSignatureLabel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
            className="w-full h-[96px] rounded-lg border border-dashed border-slate-300 dark:border-slate-600 bg-white cursor-crosshair touch-none block"
          />
        </div>

        <div className="sm:col-span-5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white p-2 flex flex-col items-center justify-center min-h-[96px]">
          {value ? (
            <img
              src={value}
              alt={t.rxDoctorSignature}
              data-testid="signature-preview-img"
              className="max-h-16 max-w-full object-contain"
            />
          ) : (
            <span className="text-[11px] text-slate-400 text-center px-2">
              {t.rxDoctorSignature}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

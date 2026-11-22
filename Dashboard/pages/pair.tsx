import React, { useCallback, useEffect, useRef, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { apiFetch, isAbortError } from '../api';
import { useVehicle } from '../context/VehicleContext';
import PageHeader from '../components/PageHeader';
import {
  ShieldCheck, CheckCircle2, KeyRound, Info, RefreshCw, Clock, ArrowRight
} from 'lucide-react';

interface ClaimedDeviceState {
  deviceId: string;
  vehicleId: string;
  vehicleName: string;
  claimedAt: number;
}

interface FirstUploadState {
  status: 'waiting' | 'received' | 'error';
  latestTimestamp: number | null;
  error: string | null;
}

export default function PairVehiclePage() {
  const router = useRouter();
  const { vehicles, activeVehicleId, isLoading: vehiclesLoading, selectVehicle, refreshVehicles } = useVehicle();

  const [pinCode, setPinCode] = useState('');
  const [selectedVehicleId, setSelectedVehicleId] = useState('');
  const [isNewVehicle, setIsNewVehicle] = useState(false);
  const [newVehicleName, setNewVehicleName] = useState('');
  const [newTankLitres, setNewTankLitres] = useState(36);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [claimedDevice, setClaimedDevice] = useState<ClaimedDeviceState | null>(null);
  const [firstUpload, setFirstUpload] = useState<FirstUploadState>({
    status: 'waiting',
    latestTimestamp: null,
    error: null,
  });
  const [checkingUpload, setCheckingUpload] = useState(false);
  const uploadCheckAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadCheckAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (router.query.code && typeof router.query.code === 'string') {
      setPinCode(router.query.code);
    }
  }, [router.query.code]);

  // Keep selectedVehicleId bound to a real authorized vehicle from VehicleContext.
  useEffect(() => {
    if (vehicles.length === 0) {
      setSelectedVehicleId('');
      return;
    }
    if (!vehicles.some(v => v.id === selectedVehicleId)) {
      const preferred = vehicles.some(v => v.id === activeVehicleId) ? activeVehicleId : vehicles[0].id;
      setSelectedVehicleId(preferred);
    }
  }, [vehicles, activeVehicleId, selectedVehicleId]);

  const checkFirstUpload = useCallback(async (deviceId: string, signal?: AbortSignal) => {
    if (!deviceId) {
      setFirstUpload(prev => (prev.status === 'received' ? prev : {
        status: 'error',
        latestTimestamp: null,
        error: 'Claim response did not include a device ID',
      }));
      return;
    }
    setCheckingUpload(true);
    try {
      const res = await apiFetch('/api/devices', { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = await res.json();
      if (!mountedRef.current || signal?.aborted) return;
      const matched = Array.isArray(list) ? list.find((d: any) => d && d.id === deviceId) : null;
      if (!matched) {
        setFirstUpload(prev => (prev.status === 'received' ? prev : {
          status: 'error',
          latestTimestamp: null,
          error: 'Paired device not found or was revoked.',
        }));
        return;
      }
      const uploadTs = matched.lastUploadAt;
      if (typeof uploadTs === 'number' && Number.isFinite(uploadTs) && uploadTs > 0) {
        setFirstUpload({
          status: 'received',
          latestTimestamp: uploadTs,
          error: null,
        });
      } else {
        setFirstUpload(prev => (prev.status === 'received' ? prev : {
          status: 'waiting',
          latestTimestamp: null,
          error: null,
        }));
      }
    } catch (err) {
      if (!mountedRef.current || signal?.aborted || isAbortError(err)) return;
      const message = err instanceof Error ? err.message : 'Unable to check upload status';
      setFirstUpload(prev => (prev.status === 'received' ? prev : {
        status: 'error',
        latestTimestamp: null,
        error: message,
      }));
    } finally {
      if (mountedRef.current && !signal?.aborted) {
        setCheckingUpload(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!claimedDevice || firstUpload.status === 'received') return;
    let disposed = false;

    const runCheck = () => {
      if (disposed) return;
      uploadCheckAbortRef.current?.abort();
      const controller = new AbortController();
      uploadCheckAbortRef.current = controller;
      void checkFirstUpload(claimedDevice.deviceId, controller.signal);
    };

    runCheck();
    const timer = setInterval(runCheck, 5000);
    return () => {
      disposed = true;
      clearInterval(timer);
      uploadCheckAbortRef.current?.abort();
    };
  }, [claimedDevice, firstUpload.status, checkFirstUpload]);

  const hasValidVehicleTarget = isNewVehicle
    ? newVehicleName.trim().length > 0
    : vehicles.some(v => v.id === selectedVehicleId);

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinCode.trim() || !hasValidVehicleTarget) return;

    setError(null);
    setLoading(true);

    try {
      const payload: Record<string, unknown> = {
        pairingCode: pinCode.trim(),
      };

      if (isNewVehicle) {
        payload.newVehicleName = newVehicleName.trim();
        payload.tankLitres = Number(newTankLitres) || 36;
      } else {
        payload.vehicleId = selectedVehicleId;
      }

      const res = await apiFetch('/api/auth/device/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to claim and pair vehicle device');
      }

      const claimedDeviceId = typeof data.deviceId === 'string' ? data.deviceId : '';
      const targetVehicleId = typeof data.vehicleId === 'string' && data.vehicleId
        ? data.vehicleId
        : (isNewVehicle ? '' : selectedVehicleId);
      const targetVehicleName = typeof data.vehicleName === 'string' && data.vehicleName
        ? data.vehicleName
        : (isNewVehicle ? newVehicleName.trim() : (vehicles.find(v => v.id === targetVehicleId)?.name || 'Vehicle'));

      await refreshVehicles();
      if (!mountedRef.current) return;
      if (targetVehicleId) {
        selectVehicle(targetVehicleId);
      }
      setFirstUpload({ status: 'waiting', latestTimestamp: null, error: null });
      setClaimedDevice({
        deviceId: claimedDeviceId,
        vehicleId: targetVehicleId,
        vehicleName: targetVehicleName,
        claimedAt: Date.now(),
      });
    } catch (err: any) {
      if (!mountedRef.current) return;
      setError(err.message || 'Error pairing device');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  return (
    <div style={{ maxWidth: '640px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <Head>
        <title>Pair Car Head Unit | OBD Telemetry</title>
        <meta name="description" content="Authorize and pair vehicle head unit device to sync telemetry" />
      </Head>

      <PageHeader
        title="Pair Car Head Unit"
        subtitle="Authorize your vehicle dashboard or Android head unit to securely sync telemetry."
      />

      {/* Step Guide */}
      <div className="glass-panel" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
        <div style={{ fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
          Pairing Process
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.5rem', fontSize: '0.78rem' }}>
          <div style={{ padding: '0.5rem', background: 'var(--surface-inset)', borderRadius: 'var(--radius-sm)' }}>
            <strong style={{ color: 'var(--accent-cyan)', display: 'block' }}>1. Display PIN</strong>
            <span style={{ color: 'var(--text-muted)' }}>On car head unit app</span>
          </div>
          <div style={{ padding: '0.5rem', background: 'var(--surface-inset)', borderRadius: 'var(--radius-sm)' }}>
            <strong style={{ color: 'var(--accent-cyan)', display: 'block' }}>2. Enter Code</strong>
            <span style={{ color: 'var(--text-muted)' }}>Match PIN in form below</span>
          </div>
          <div style={{ padding: '0.5rem', background: 'var(--surface-inset)', borderRadius: 'var(--radius-sm)' }}>
            <strong style={{ color: 'var(--accent-cyan)', display: 'block' }}>3. Authorize</strong>
            <span style={{ color: 'var(--text-muted)' }}>Authorize this device</span>
          </div>
          <div style={{ padding: '0.5rem', background: 'var(--surface-inset)', borderRadius: 'var(--radius-sm)' }}>
            <strong style={{ color: 'var(--accent-cyan)', display: 'block' }}>4. Verify Upload</strong>
            <span style={{ color: 'var(--text-muted)' }}>Plug OBD & test read</span>
          </div>
        </div>
      </div>

      {/* Post-Claim Verification Steps */}
      {claimedDevice && (
        <section
          className="glass-panel"
          aria-label="Pairing verification status"
          style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.9rem', borderColor: 'var(--accent-green)' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
            <strong style={{ fontSize: '0.95rem', color: 'var(--text-primary)' }}>
              Pairing Checklist — {claimedDevice.vehicleName}
            </strong>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              Authorized {new Date(claimedDevice.claimedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {/* Step 1: Device authorized */}
            <div style={{
              padding: '0.75rem 0.9rem',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--accent-green-bg)',
              border: '1px solid var(--accent-green)',
              color: 'var(--accent-green)',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              gap: '0.6rem',
            }}>
              <CheckCircle2 size={18} style={{ flexShrink: 0 }} />
              <div>
                <strong style={{ display: 'block' }}>Device authorized</strong>
                <span style={{ fontSize: '0.78rem', opacity: 0.9 }}>
                  Head unit token issued for {claimedDevice.vehicleName}.
                </span>
              </div>
            </div>

            {/* Step 2: First upload received */}
            <div style={{
              padding: '0.75rem 0.9rem',
              borderRadius: 'var(--radius-sm)',
              background: firstUpload.status === 'received'
                ? 'var(--accent-green-bg)'
                : firstUpload.status === 'error'
                ? 'var(--accent-amber-bg)'
                : 'var(--surface-inset)',
              border: `1px solid ${
                firstUpload.status === 'received'
                  ? 'var(--accent-green)'
                  : firstUpload.status === 'error'
                  ? 'var(--accent-amber)'
                  : 'var(--border)'
              }`,
              color: firstUpload.status === 'received'
                ? 'var(--accent-green)'
                : firstUpload.status === 'error'
                ? 'var(--accent-amber)'
                : 'var(--text-primary)',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexWrap: 'wrap',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                {firstUpload.status === 'received' ? (
                  <CheckCircle2 size={18} style={{ flexShrink: 0 }} />
                ) : (
                  <Clock size={18} style={{ flexShrink: 0 }} />
                )}
                <div>
                  <strong style={{ display: 'block' }}>First upload received</strong>
                  <span style={{ fontSize: '0.78rem', color: firstUpload.status === 'received' ? 'inherit' : 'var(--text-secondary)' }}>
                    {firstUpload.status === 'received' && firstUpload.latestTimestamp
                      ? `Telemetry sample arrived at ${new Date(firstUpload.latestTimestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.`
                      : firstUpload.status === 'error'
                      ? `Could not verify upload status (${firstUpload.error}).`
                      : 'Waiting for first telemetry upload from this paired head unit.'}
                  </span>
                </div>
              </div>

              {firstUpload.status !== 'received' && claimedDevice.deviceId && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={checkingUpload}
                  onClick={() => {
                    uploadCheckAbortRef.current?.abort();
                    const controller = new AbortController();
                    uploadCheckAbortRef.current = controller;
                    void checkFirstUpload(claimedDevice.deviceId, controller.signal);
                  }}
                  style={{ padding: '0.35rem 0.65rem', fontSize: '0.78rem' }}
                >
                  <RefreshCw size={13} />
                  <span>{checkingUpload ? 'Checking...' : 'Check now'}</span>
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', paddingTop: '0.25rem' }}>
            <Link href="/" className="btn-primary">
              <span>View readings</span>
              <ArrowRight size={15} />
            </Link>
            <Link href="/garage" className="btn-secondary">
              <span>Manage garage</span>
            </Link>
          </div>
        </section>
      )}

      {/* Form Card */}
      <div className="glass-panel" style={{ padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        {error && (
          <div className="form-error">
            {error}
          </div>
        )}

        <form onSubmit={handlePair} style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {/* PIN Code Field */}
          <div>
            <label htmlFor="pin-input" className="form-label" style={{ fontWeight: 600 }}>
              6-Digit Pairing PIN
            </label>
            <div style={{ position: 'relative' }}>
              <KeyRound size={18} color="var(--accent-cyan)" style={{ position: 'absolute', left: '0.85rem', top: '50%', transform: 'translateY(-50%)' }} />
              <input
                id="pin-input"
                type="text"
                required
                maxLength={10}
                placeholder="e.g. 842-195"
                value={pinCode}
                onChange={(e) => setPinCode(e.target.value)}
                className="form-input"
                style={{
                  paddingLeft: '2.5rem',
                  fontSize: '1.25rem',
                  fontFamily: 'monospace',
                  fontWeight: 700,
                  letterSpacing: '0.15em',
                  textAlign: 'center'
                }}
              />
            </div>
            <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.35rem', textAlign: 'center' }}>
              Pairing PIN expires after 10 minutes. A fresh PIN can be requested in the car app.
            </p>
          </div>

          {/* Vehicle Assignment */}
          <div>
            <label htmlFor="pair-vehicle-select" className="form-label" style={{ fontWeight: 600 }}>
              Assign to Vehicle Profile
            </label>

            <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.75rem' }}>
              <button
                type="button"
                onClick={() => setIsNewVehicle(false)}
                className={!isNewVehicle ? 'btn-primary' : 'btn-secondary'}
                style={{ flex: 1, padding: '0.45rem' }}
              >
                Existing Vehicle
              </button>
              <button
                type="button"
                onClick={() => setIsNewVehicle(true)}
                className={isNewVehicle ? 'btn-primary' : 'btn-secondary'}
                style={{ flex: 1, padding: '0.45rem' }}
              >
                + Add New Vehicle
              </button>
            </div>

            {!isNewVehicle ? (
              vehicles.length > 0 ? (
                <select
                  id="pair-vehicle-select"
                  value={selectedVehicleId}
                  onChange={(e) => setSelectedVehicleId(e.target.value)}
                  className="form-select"
                >
                  {vehicles.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.id}) {v.tankLitres ? `— ${v.tankLitres}L` : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <div style={{
                  padding: '0.75rem 0.85rem',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--surface-inset)',
                  border: '1px solid var(--border)',
                  fontSize: '0.825rem',
                  color: 'var(--text-secondary)',
                }}>
                  {vehiclesLoading
                    ? 'Loading authorized vehicles...'
                    : 'No authorized vehicles found. Switch to “+ Add New Vehicle” or ask an administrator to assign one.'}
                </div>
              )
            ) : (
              <div style={{
                padding: '0.85rem',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--surface-inset)',
                border: '1px solid var(--border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.75rem'
              }}>
                <div>
                  <label htmlFor="pair-new-vehicle-name" className="form-label">
                    Vehicle Name / Model
                  </label>
                  <input
                    id="pair-new-vehicle-name"
                    type="text"
                    placeholder="e.g. Perodua Axia SE"
                    value={newVehicleName}
                    onChange={(e) => setNewVehicleName(e.target.value)}
                    className="form-input"
                    required={isNewVehicle}
                  />
                </div>
                <div>
                  <label htmlFor="pair-new-tank-litres" className="form-label">
                    Fuel Tank Capacity (Litres)
                  </label>
                  <input
                    id="pair-new-tank-litres"
                    type="number"
                    step="0.1"
                    placeholder="36"
                    value={newTankLitres}
                    onChange={(e) => setNewTankLitres(Number(e.target.value))}
                    className="form-input"
                  />
                </div>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={loading || !pinCode.trim() || !hasValidVehicleTarget}
            className="btn-primary"
            style={{ width: '100%', padding: '0.75rem', marginTop: '0.5rem' }}
          >
            <ShieldCheck size={18} />
            <span>{loading ? 'Authorizing & Pairing...' : 'Authorize & Link Car Head Unit'}</span>
          </button>
        </form>
      </div>

      <div className="glass-panel" style={{ padding: '1rem', display: 'flex', gap: '0.75rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
        <Info size={18} color="var(--accent-cyan)" style={{ flexShrink: 0 }} />
        <span>
          Authorizing links this vehicle device to your account. Note that pairing alone does not confirm a successful OBD reading or upload until the adapter connects with vehicle ignition on.
        </span>
      </div>
    </div>
  );
}

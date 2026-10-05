// Minimal Solana wallet binding (Phantom / any wallet exposing window.solana).
// Only `connect` is used — LUSCA never asks for a signature or a transaction;
// the address is just where INK is attributed.
import { create } from 'zustand'

const STORAGE_KEY = 'lusca.wallet'
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const B58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

/**
 * True only for a Solana public key: 32–44 base58 characters that decode to
 * exactly 32 bytes. Anything else (0x hex, emails, URLs, spaces, a stale or
 * hand-edited localStorage value) is rejected and never stored or sent.
 */
export function isSolanaAddress(s: unknown): s is string {
  if (typeof s !== 'string' || !B58_RE.test(s)) return false
  // base58 → bytes (little-endian accumulator); leading '1's are leading zero bytes
  const bytes: number[] = []
  for (const ch of s) {
    let carry = B58.indexOf(ch)
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58
      bytes[i] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
    if (bytes.length > 32) return false
  }
  let zeros = 0
  while (zeros < s.length && s[zeros] === '1') zeros++
  return bytes.length + zeros === 32
}

function readStored(): string | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    if (v === null) return null
    if (isSolanaAddress(v)) return v
    localStorage.removeItem(STORAGE_KEY) // malformed or tampered: drop it
  } catch {
    /* storage unavailable */
  }
  return null
}

interface SolProvider {
  isPhantom?: boolean
  publicKey?: { toString(): string } | null
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toString(): string } }>
  disconnect(): Promise<void>
  on?(ev: string, fn: (...a: unknown[]) => void): void
}

declare global {
  interface Window {
    solana?: SolProvider
    phantom?: { solana?: SolProvider }
  }
}

function provider(): SolProvider | null {
  return window.phantom?.solana ?? window.solana ?? null
}

interface WalletState {
  address: string | null
  available: boolean
  connecting: boolean
  error: string | null
  connect: () => Promise<void>
  disconnect: () => Promise<void>
}

export const useWallet = create<WalletState>((set) => ({
  address: readStored(),
  available: typeof window !== 'undefined' && !!provider(),
  connecting: false,
  error: null,
  connect: async () => {
    const p = provider()
    if (!p) {
      set({ error: 'No Solana wallet found. Install Phantom, or continue without one — INK is tracked per device.' })
      window.open('https://phantom.com/', '_blank', 'noopener')
      return
    }
    set({ connecting: true, error: null })
    try {
      const r = await p.connect()
      const address = String(r?.publicKey?.toString?.() ?? '').trim()
      if (!isSolanaAddress(address)) {
        // not a Solana public key: ignore it entirely (never stored, never sent)
        set({ connecting: false, error: 'The wallet did not return a Solana address. Nothing was saved.' })
        return
      }
      try {
        localStorage.setItem(STORAGE_KEY, address)
      } catch {
        /* storage unavailable */
      }
      set({ address, connecting: false })
    } catch (e) {
      set({ connecting: false, error: e instanceof Error ? e.message : 'Connection rejected' })
    }
  },
  disconnect: async () => {
    try {
      await provider()?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* storage unavailable */
    }
    set({ address: null })
  },
}))

export function shortAddr(a: string | null): string {
  if (!a) return '—'
  return `${a.slice(0, 4)}…${a.slice(-4)}`
}

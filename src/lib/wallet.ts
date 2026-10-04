// Minimal Solana wallet binding (Phantom / any wallet exposing window.solana).
// Only `connect` is used — LUSCA never asks for a signature or a transaction;
// the address is just where INK is attributed.
import { create } from 'zustand'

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
  address: (() => {
    try {
      return localStorage.getItem('lusca.wallet')
    } catch {
      return null
    }
  })(),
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
      const address = r.publicKey.toString()
      try {
        localStorage.setItem('lusca.wallet', address)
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
      localStorage.removeItem('lusca.wallet')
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

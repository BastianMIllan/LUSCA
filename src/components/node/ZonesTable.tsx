import { ZONES } from '@shared/protocol'
import { useNeuron } from '@/lib/gpu'

export function ZonesTable() {
  const zone = useNeuron((s) => s.zone)
  return (
    <section className="nd-sec" aria-labelledby="zones-h">
      <header className="sec-head">
        <p className="sec-k mono">
          <span className="sec-i">07 /</span> the reference — five depths, set by measured fp32 GFLOPS
        </p>
        <h2 id="zones-h" className="display">
          Zones
        </h2>
      </header>
      <div className="zt-wrap" tabIndex={0} role="region" aria-label="Zones reference table">
        <table className="zt">
          <thead>
            <tr>
              <th scope="col">zone</th>
              <th scope="col" className="zt-name">
                name
              </th>
              <th scope="col">depth</th>
              <th scope="col" className="r">
                min gflops
              </th>
              <th scope="col">vram guidance</th>
              <th scope="col" className="r">
                ink / gflop
              </th>
            </tr>
          </thead>
          <tbody>
            {ZONES.map((z, i) => (
              <tr key={z.zone} className={z.zone === zone ? 'zt-you' : undefined} style={{ ['--zi' as string]: i }}>
                <th scope="row" className="zt-code display">
                  {z.zone}
                  {z.zone === zone && <span className="tag hot zt-tag">you</span>}
                </th>
                <td className="mono zt-name">{z.name}</td>
                <td className="mono">{z.depth}</td>
                <td className="r num">{z.minGflops.toLocaleString('en-US')}</td>
                <td className="mono">{z.vram}</td>
                <td className="r num zt-w">×{z.bonus.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="zt-foot mono">
        jobs grow 4× in FLOPs per zone · INK is paid per verified GFLOP with a +15% bonus per zone · INK is testnet points, not money
      </p>
    </section>
  )
}

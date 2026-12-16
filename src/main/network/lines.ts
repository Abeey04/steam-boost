import type { NetworkInterfaceInfo } from '../../shared/network'
import type { ConnectionDetails } from './details'
import { isTether } from './names'

// Which connections leave through the same router. Those are two ways to one internet line, so using
// both adds little or nothing: the commonest reason Steam Boost doesn't help.

export interface SharedLine {
  /** NetworkInterfaceInfo ids, two or more, in the order the networks came in. */
  ids: string[]
  /** It's one router by its hardware address. Otherwise only by its address and the subnet, which
   * two routers can have in common: many come set to 192.168.1.1. */
  sure: boolean
}

/** The connections that share a line, by the router each goes out through. Virtual adapters are left
 * out: a VPN runs over one of the others. */
export function sharedLines(
  networks: readonly NetworkInterfaceInfo[],
  details: ReadonlyMap<string, ConnectionDetails>
): SharedLine[] {
  const macOf = (network: NetworkInterfaceInfo): string | null =>
    details.get(network.id)?.gatewayMac ?? null
  const sameRouter = (one: NetworkInterfaceInfo, two: NetworkInterfaceInfo): boolean => {
    // Each phone or modem is its own way out, though two of a kind can look the same from here:
    // older Androids are all at 192.168.42.129, and every Huawei stick has one hardware address.
    if (isTether(one) && isTether(two)) return false
    const gateway = details.get(one.id)?.gateway
    if (!gateway || !details.get(two.id)?.gateway) return false
    if (macOf(one) && macOf(two)) return macOf(one) === macOf(two)
    const subnet = subnetOf(one)
    return (
      gateway === details.get(two.id)?.gateway && subnet !== undefined && subnet === subnetOf(two)
    )
  }
  const lines: NetworkInterfaceInfo[][] = []
  for (const network of networks) {
    if (network.virtual) continue
    const line = lines.find((others) => others.every((other) => sameRouter(other, network)))
    if (line) line.push(network)
    else lines.push([network])
  }
  return lines
    .filter((line) => line.length > 1)
    .map((line) => ({
      ids: line.map((network) => network.id),
      sure: line.every((network) => macOf(network) !== null)
    }))
}

const subnetOf = (network: NetworkInterfaceInfo): string | undefined =>
  network.addresses.find((own) => own.subnet)?.subnet

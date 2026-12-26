import { expect, test } from "bun:test";
import { canonicalAddress } from "../../src/core/private-address";
import { ownAddresses, screenHost, type Resolve } from "../../src/infra/public-resolve";

/** A stub DNS that answers from `table` and counts what it was asked. */
function dns(table: Record<string, string[]>) {
  const asked: string[] = [];
  const resolve: Resolve = async (host) => {
    asked.push(host);
    if (!(host in table)) throw new Error(`queryA ENOTFOUND ${host}`);
    return table[host]!;
  };
  return { asked, resolve };
}
const none = () => [];

test("resolves once and gives the address it checked, an IPv4 one first", async () => {
  const { asked, resolve } = dns({ "example.com": ["2606:2800:21f:cb07:6820:80da:af6b:8b2c", "93.184.215.14"] });
  expect(await screenHost("example.com", resolve, none)).toEqual({ address: "93.184.215.14", addresses: ["2606:2800:21f:cb07:6820:80da:af6b:8b2c", "93.184.215.14"] });
  expect(asked).toEqual(["example.com"]);
  expect(await screenHost("v6.example", dns({ "v6.example": ["2606:4700::1111"] }).resolve, none)).toEqual({ address: "2606:4700:0:0:0:0:0:1111", addresses: ["2606:4700:0:0:0:0:0:1111"] });
});

test("one private address among public ones refuses the host (DNS rebinding)", async () => {
  const { asked, resolve } = dns({ "rebind.example": ["93.184.215.14", "127.0.0.1"], "meta.example": ["169.254.169.254"], "ula.example": ["fd00::1"], "mapped.example": ["::ffff:10.0.0.1"] });
  expect(await screenHost("rebind.example", resolve, none)).toEqual({ private: "127.0.0.1" });
  expect(await screenHost("meta.example", resolve, none)).toEqual({ private: "169.254.169.254" });
  expect(await screenHost("ula.example", resolve, none)).toEqual({ private: "fd00:0:0:0:0:0:0:1" });
  expect(await screenHost("mapped.example", resolve, none)).toEqual({ private: "10.0.0.1" });
  expect(asked).toEqual(["rebind.example", "meta.example", "ula.example", "mapped.example"]);
});

test("the gateway's own addresses are refused, in any spelling", async () => {
  const own = () => ["127.0.0.1", "203.0.114.7", "2a01:4f8::7"];
  expect(await screenHost("me.example", dns({ "me.example": ["203.0.114.7"] }).resolve, own)).toEqual({ private: "203.0.114.7" });
  expect(await screenHost("me6.example", dns({ "me6.example": ["2A01:4F8:0::7"] }).resolve, own)).toEqual({ private: "2a01:4f8:0:0:0:0:0:7" });
});

test("an octal-looking host is a name: what the resolver makes of it is what is checked", async () => {
  const { asked, resolve } = dns({ "012.0.0.1": ["10.0.0.1"], "0177.0.0.1": ["127.0.0.1"] });
  expect(await screenHost("012.0.0.1", resolve, none)).toEqual({ private: "10.0.0.1" });
  expect(await screenHost("0177.0.0.1", resolve, none)).toEqual({ private: "127.0.0.1" });
  expect(asked).toEqual(["012.0.0.1", "0177.0.0.1"]);
});

test("an address is connected to in the spelling it was judged in", async () => {
  expect(await screenHost("[2606:4700::1111]", dns({}).resolve, none)).toMatchObject({ address: "2606:4700:0:0:0:0:0:1111" });
  expect(await screenHost("::ffff:93.184.215.14", dns({}).resolve, none)).toMatchObject({ address: "93.184.215.14" });
});

test("an address is not resolved; a name that does not resolve fails", async () => {
  const { asked, resolve } = dns({});
  expect(await screenHost("93.184.215.14", resolve, none)).toEqual({ address: "93.184.215.14", addresses: ["93.184.215.14"] });
  expect(await screenHost("10.0.0.1", resolve, none)).toEqual({ private: "10.0.0.1" });
  expect(asked).toEqual([]);
  expect(await screenHost("nowhere.example", resolve, none)).toEqual({ failed: "cannot resolve nowhere.example: queryA ENOTFOUND nowhere.example" });
  expect(await screenHost("empty.example", dns({ "empty.example": [] }).resolve, none)).toEqual({ failed: "cannot resolve empty.example: no address" });
});

test("a resolver that does not answer in time fails, without the answer it never gave", async () => {
  expect(await screenHost("slow.example", () => new Promise<string[]>(() => {}), none, 20)).toEqual({ failed: "cannot resolve slow.example: timed out after 20 ms" });
});

test("with lan, the local network passes and is marked; this machine, loopback and reserved ranges never do", async () => {
  const { resolve } = dns({ "printer.example": ["192.168.2.120"], "ula.example": ["fd00::1"], "rebind.example": ["192.168.2.120", "127.0.0.1"], "meta.example": ["169.254.169.254"], "cgnat.example": ["100.64.1.1"] });
  const lan = (host: string, own: () => string[] = none) => screenHost(host, resolve, own, undefined, true);
  expect(await lan("printer.example")).toEqual({ address: "192.168.2.120", addresses: ["192.168.2.120"], lan: "192.168.2.120" });
  expect(await lan("192.168.2.120")).toEqual({ address: "192.168.2.120", addresses: ["192.168.2.120"], lan: "192.168.2.120" });
  expect(await lan("ula.example")).toMatchObject({ lan: "fd00:0:0:0:0:0:0:1" });
  expect(await lan("printer.example", () => ["192.168.2.120"])).toEqual({ private: "192.168.2.120" });
  expect(await lan("rebind.example")).toEqual({ private: "127.0.0.1" });
  expect(await lan("meta.example")).toEqual({ private: "169.254.169.254" });
  expect(await lan("cgnat.example")).toEqual({ private: "100.64.1.1" });
  expect(await lan("127.0.0.1")).toEqual({ private: "127.0.0.1" });
});

test("the networks of this machine's VMs and containers are this machine: never let through, the real network is", async () => {
  const face = (address: string, cidr: string) => [{ address, cidr, netmask: "", family: address.includes(":") ? "IPv6" : "IPv4", mac: "", internal: false } as never];
  const own = () => ownAddresses({ en1: face("192.168.2.2", "192.168.2.2/24"), bridge0: face("192.168.9.1", "192.168.9.1/24"), bridge100: [...face("192.168.139.3", "192.168.139.3/23"), ...face("fd07:b51a:cc66::1", "fd07:b51a:cc66::1/64")], docker0: face("172.17.0.1", "172.17.0.1/16") });
  expect(own()).toEqual(["192.168.2.2", "192.168.9.1", "192.168.139.3", "192.168.139.3/23", "fd07:b51a:cc66::1", "fd07:b51a:cc66::1/64", "172.17.0.1", "172.17.0.1/16"]);
  const lan = (host: string) => screenHost(host, async () => [], own, undefined, true);
  expect(await lan("192.168.2.120")).toMatchObject({ lan: "192.168.2.120" });
  expect(await lan("192.168.9.7")).toMatchObject({ lan: "192.168.9.7" }); // bridge0 is Thunderbolt's: a real network
  expect(await lan("10.0.0.5")).toMatchObject({ lan: "10.0.0.5" }); // routed, beyond this machine's own subnets
  for (const address of ["192.168.138.20", "192.168.139.200", "172.17.0.2", "192.168.2.2"]) expect(await lan(address)).toEqual({ private: address });
  expect(await lan("fd07:b51a:cc66::9")).toEqual({ private: "fd07:b51a:cc66:0:0:0:0:9" });
  // Linux names: Docker's user networks, libvirt, LXD, a CNI; a real NIC and a VPN are not virtual networks of this machine.
  const linux = ownAddresses(Object.fromEntries(["br-3f2a9c1d0e4b", "virbr0", "lxdbr0", "cni0", "docker_gwbridge", "enp3s0", "eth0", "wlan0", "wg0", "br0"].map((name, index) => [name, face(`10.9.${index}.1`, `10.9.${index}.1/24`)])));
  expect(linux.filter((entry) => entry.includes("/"))).toEqual(["10.9.0.1/24", "10.9.1.1/24", "10.9.2.1/24", "10.9.3.1/24", "10.9.4.1/24"]);
  expect(await lan("fd07:b51a:cc67::9")).toMatchObject({ lan: "fd07:b51a:cc67:0:0:0:0:9" });
});

test("with lan, this machine and its VMs' networks are refused in every IPv6 form that carries their IPv4 address", async () => {
  const face = (address: string, cidr: string) => [{ address, cidr, netmask: "", family: "IPv4", mac: "", internal: false } as never];
  const own = () => ownAddresses({ en0: face("192.168.1.5", "192.168.1.5/24"), bridge100: face("192.168.64.1", "192.168.64.1/24") });
  const answers = { "vm.example": ["::ffff:c0a8:4002"], "nat64-vm.example": ["64:ff9b::c0a8:4002"], "compat-vm.example": ["::c0a8:4002"], "6to4-vm.example": ["2002:c0a8:4002::1"], "me.example": ["::FFFF:C0A8:0105"], "nat64-me.example": ["64:ff9b::192.168.1.5"], "printer.example": ["::ffff:c0a8:0178"] };
  const lan = (host: string) => screenHost(host, dns(answers).resolve, own, undefined, true);
  // A container on the VM bridge (192.168.64.2) and this machine (192.168.1.5), each in a form `inSubnet` and the own-address set missed.
  expect(await lan("vm.example")).toEqual({ private: "0:0:0:0:0:ffff:c0a8:4002" });
  expect(await lan("nat64-vm.example")).toEqual({ private: "64:ff9b:0:0:0:0:c0a8:4002" });
  expect(await lan("compat-vm.example")).toEqual({ private: "0:0:0:0:0:0:c0a8:4002" });
  expect(await lan("6to4-vm.example")).toEqual({ private: "2002:c0a8:4002:0:0:0:0:1" });
  expect(await lan("me.example")).toEqual({ private: "0:0:0:0:0:ffff:c0a8:105" });
  expect(await lan("nat64-me.example")).toEqual({ private: "64:ff9b:0:0:0:0:c0a8:105" });
  expect(await lan("::ffff:c0a8:4002")).toEqual({ private: "0:0:0:0:0:ffff:c0a8:4002" });
  // Another device on the local network still passes, in its hex form too.
  expect(await lan("printer.example")).toMatchObject({ lan: "0:0:0:0:0:ffff:c0a8:178" });
});

test("an IPv4-mapped spelling of this machine, its VMs or containers is still this machine, hex or dotted", async () => {
  const face = (address: string, cidr: string) => [{ address, cidr, netmask: "", family: "IPv4", mac: "", internal: false } as never];
  const own = () => ownAddresses({ en0: face("192.168.1.10", "192.168.1.10/24"), bridge100: face("192.168.64.1", "192.168.64.1/24"), docker0: face("172.17.0.1", "172.17.0.1/16") });
  const forms = [
    "::ffff:ac11:2", // a container
    "::ffff:c0a8:4001", // this machine on the VM bridge
    "::ffff:c0a8:10a", // this machine's LAN address
    "0:0:0:0:0:ffff:c0a8:4002", // a VM, written out
    "::FFFF:AC11:2",
    "0:0:0:0:0:FFFF:192.168.1.10",
    "[::ffff:c0a8:4001]",
    "::ffff:172.17.0.2",
  ];
  for (const lan of [true, false]) {
    for (const form of forms) {
      const resolved = dns({ "box.example": [form] }).resolve;
      expect(await screenHost(form, dns({}).resolve, own, undefined, lan)).toEqual({ private: canonicalAddress(form) });
      expect(await screenHost("box.example", resolved, own, undefined, lan)).toEqual({ private: canonicalAddress(form) });
    }
  }
  // Another device on the local network, mapped, is as it was: let through with lan.
  expect(await screenHost("::ffff:c0a8:178", dns({}).resolve, own, undefined, true)).toMatchObject({ lan: "0:0:0:0:0:ffff:c0a8:178" });
});

test("cloud metadata is never let through, IPv6 or IPv4, in any spelling, with lan or without", async () => {
  const forms = [
    "fd00:ec2::254", // AWS
    "FD00:EC2:0:0:0:0:0:254",
    "[fd00:ec2::254]",
    "fd00:ec2::254%en0",
    "fd20:ce::254", // Google Cloud
    "fd00:c1::a9fe:a9fe", // Oracle Cloud
    "fd00:c1::169.254.169.254",
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::FFFF:A9FE:A9FE",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "64:ff9b::a9fe:a9fe",
    "100.100.100.200", // Alibaba Cloud
    "::ffff:6464:64c8",
  ];
  for (const lan of [true, false]) {
    for (const form of forms) {
      const resolved = dns({ "meta.example": ["93.184.215.14", form] }).resolve;
      expect(await screenHost(form, dns({}).resolve, none, undefined, lan)).toEqual({ private: canonicalAddress(form) });
      expect(await screenHost("meta.example", resolved, none, undefined, lan)).toEqual({ private: canonicalAddress(form) });
    }
  }
  // The rest of the unique local range is still the local network.
  expect(await screenHost("fd00:ec2::253", dns({}).resolve, none, undefined, true)).toMatchObject({ lan: "fd00:ec2:0:0:0:0:0:253" });
});

test("Scaleway's and Akamai Cloud's IPv6 metadata addresses are refused with lan or without, in any spelling", async () => {
  for (const lan of [true, false]) {
    for (const form of ["fd00:42::42", "FD00:42:0:0:0:0:0:42", "[fd00:42::42]", "fd00:a9fe:a9fe::1", "fd00:a9fe:a9fe:0:0:0:0:1", "fe80::a9fe:a9fe", "169.254.42.42", "::ffff:a9fe:2a2a"]) {
      expect([form, lan, await screenHost(form, dns({}).resolve, none, undefined, lan)]).toEqual([form, lan, { private: canonicalAddress(form) }]);
      expect([form, lan, await screenHost("meta.example", dns({ "meta.example": [form] }).resolve, none, undefined, lan)]).toEqual([form, lan, { private: canonicalAddress(form) }]);
    }
  }
  expect(await screenHost("fd00:42::43", dns({}).resolve, none, undefined, true)).toMatchObject({ lan: "fd00:42:0:0:0:0:0:43" });
});

test("NAT64 or 6to4 carrying this machine's own public IPv4 address is this machine, never public", async () => {
  const own = () => ["127.0.0.1", "203.0.114.7"];
  for (const lan of [true, false]) {
    for (const form of ["64:ff9b::cb00:7207", "64:ff9b::203.0.114.7", "2002:cb00:7207::1", "::ffff:cb00:7207", "203.0.114.7"]) {
      expect([form, lan, await screenHost("me.example", dns({ "me.example": [form] }).resolve, own, undefined, lan)]).toEqual([form, lan, { private: canonicalAddress(form) }]);
    }
  }
  // Another public address in the same forms is still public.
  expect(await screenHost("other.example", dns({ "other.example": ["64:ff9b::cb00:7208"] }).resolve, own)).toMatchObject({ address: "64:ff9b:0:0:0:0:cb00:7208" });
});

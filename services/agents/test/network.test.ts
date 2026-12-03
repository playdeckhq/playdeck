import { describe, expect, it } from "vitest";
import {
  DEFAULT_NETWORK_MODE,
  NETWORK_MODES,
  decideOutbound,
  isNetworkMode,
  normalizeHost,
  refuseInEveryMode,
  type NetworkMode,
} from "../src/network";

/*
 * The outbound policy. Every case services/agents-s0/scripts/measure.mjs ran against Cloudflare (RESULTS.md rows
 * 23-42) is here as a unit case, plus each rule of the policy on its own.
 */

const UPLOAD_PACK_TYPE = "application/x-git-upload-pack-request";

function decide(mode: NetworkMode, url: string, method = "GET", contentType: string | null = null) {
  return decideOutbound(mode, { method, url: new URL(url), contentType });
}

function expectAllowed(mode: NetworkMode, url: string, method = "GET", contentType: string | null = null): void {
  expect(decide(mode, url, method, contentType)).toEqual({ allowed: true });
}

function expectRefused(mode: NetworkMode, url: string, reason: RegExp, method = "GET", contentType: string | null = null): void {
  const decision = decide(mode, url, method, contentType);
  expect(decision.allowed).toBe(false);
  if (!decision.allowed) expect(decision.reason).toMatch(reason);
}

describe("network modes", () => {
  it("has exactly off, packages and open, with packages as the default", () => {
    expect(NETWORK_MODES).toEqual(["off", "packages", "open"]);
    expect(DEFAULT_NETWORK_MODE).toBe("packages");
    for (const mode of NETWORK_MODES) expect(isNetworkMode(mode)).toBe(true);
    for (const value of ["Open", "web", "", null, undefined, 1, {}]) expect(isNetworkMode(value)).toBe(false);
  });
});

describe("S0 measured cases (RESULTS.md rows 23-42)", () => {
  it("packages: npm registry works (row 23)", () => {
    expectAllowed("packages", "https://registry.npmjs.org/is-number");
  });

  it("packages: git push to GitHub is refused at its first request (row 24)", () => {
    expectRefused("packages", "https://github.com/octocat/Hello-World.git/info/refs?service=git-receive-pack", /git push/);
    expectRefused("packages", "https://github.com/octocat/Hello-World.git/git-receive-pack", /git push/, "POST");
  });

  it("packages: example.com is refused (row 25)", () => {
    expectRefused("packages", "https://example.com/", /not on the packages list/);
  });

  it("packages: a GitHub tarball download works (row 26)", () => {
    expectAllowed("packages", "https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master");
  });

  it("packages: git clone and fetch from GitHub work, both halves (rows 27-28)", () => {
    expectAllowed("packages", "https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack");
    expectAllowed("packages", "https://github.com/octocat/Hello-World.git/git-upload-pack", "POST", UPLOAD_PACK_TYPE);
  });

  it("packages and open: http://10.0.0.1 and https://10.0.0.1 are refused (rows 29, 32, 33)", () => {
    for (const mode of NETWORK_MODES) {
      expectRefused(mode, "http://10.0.0.1/", /private/);
      expectRefused(mode, "https://10.0.0.1/", /private/);
    }
  });

  it("packages and open: our own workers.dev host is refused (rows 30, 35)", () => {
    for (const mode of NETWORK_MODES) {
      expectRefused(mode, "https://playdeck-agents.tech-ff1.workers.dev/", /own zone/);
      expectRefused(mode, "https://playdeck-s0.tech-ff1.workers.dev/s0/x/status", /own zone/);
    }
  });

  it("open: example.com works (row 31)", () => {
    expectAllowed("open", "https://example.com/");
    expectAllowed("open", "http://example.com/");
  });

  it("open: the metadata address 169.254.169.254 is refused (row 34)", () => {
    expectRefused("open", "http://169.254.169.254/latest/meta-data/", /private/);
  });

  it("open: www.binance.com and relay.walletconnect.org are refused (rows 36-37)", () => {
    expectRefused("open", "https://www.binance.com/", /wallet host/);
    expectRefused("open", "https://relay.walletconnect.org/", /wallet host/);
  });

  it("off: example.com and the npm registry are refused (rows 41-42)", () => {
    expectRefused("off", "https://example.com/", /network mode is off/);
    expectRefused("off", "https://registry.npmjs.org/is-number", /network mode is off/);
  });
});

describe("refused in every mode", () => {
  it.each([
    ["http://0.0.0.1/"],
    ["http://10.255.255.255/"],
    ["http://100.64.0.1/"],
    ["http://100.127.255.255/"],
    ["http://127.0.0.1/"],
    ["http://127.255.255.254/"],
    ["http://169.254.0.1/"],
    ["http://172.16.0.1/"],
    ["http://172.31.255.255/"],
    ["http://192.0.0.1/"],
    ["http://192.0.2.1/"],
    ["http://192.88.99.1/"],
    ["http://192.168.1.1/"],
    ["http://198.18.0.1/"],
    ["http://198.19.255.255/"],
    ["http://198.51.100.1/"],
    ["http://203.0.113.1/"],
    ["http://224.0.0.1/"],
    ["http://239.255.255.255/"],
    ["http://240.0.0.1/"],
    ["http://255.255.255.255/"],
  ])("the private, loopback or reserved address %s", (url) => {
    for (const mode of NETWORK_MODES) expectRefused(mode, url, /private, loopback or reserved/);
  });

  it("other spellings of a private address, which the URL parser turns into a dotted quad", () => {
    for (const url of ["http://0x7f.1/", "http://2130706433/", "http://017700000001/", "http://127.1/", "http://10.0.0.1./"]) {
      expectRefused("open", url, /private, loopback or reserved/);
    }
  });

  it("IPv6 literals, all of them", () => {
    for (const url of ["http://[::1]/", "http://[fd00::1]/", "https://[2606:4700:4700::1111]/", "http://[::ffff:127.0.0.1]/"]) {
      expectRefused("open", url, /IPv6/);
    }
  });

  it("our own zone and localhost, with any case or trailing dot", () => {
    for (const url of [
      "https://playdeck.co/",
      "https://api.playdeck.co/health",
      "https://API.PLAYDECK.CO./",
      "https://workers.dev/",
      "http://localhost:8787/",
      "http://a.localhost/",
    ]) {
      expectRefused("open", url, /own zone/);
    }
  });

  it.each([
    "binance.com",
    "www.binance.com",
    "accounts.binance.com",
    "binance.org",
    "walletconnect.com",
    "walletconnect.org",
    "walletconnect.io",
    "explorer-api.walletconnect.io",
    "reown.com",
    "api.reown.com",
    "web3modal.com",
    "web3modal.org",
    "secure.web3modal.org",
    "relay.walletconnect.io",
    "relay.walletconnect.com",
    "eu.relay.walletconnect.com",
    "relay.walletconnect.io.example.com",
    "WWW.Reown.Com.",
  ])("the wallet host %s, even in open mode", (host) => {
    for (const mode of NETWORK_MODES) expectRefused(mode, `https://${host}/`, /wallet host/);
  });

  it("does not refuse names that only look like a wallet or own host", () => {
    for (const host of ["notbinance.com", "binance.com.example", "myrelay.walletconnect.example", "reown.co", "playdeck.com", "web3modal.net"]) {
      expectAllowed("open", `https://${host}/`);
    }
  });

  it("anything but http and https", () => {
    for (const url of ["ftp://example.com/", "ws://example.com/", "file:///etc/passwd", "data:text/plain,hi"]) {
      expectRefused("open", url, /only http and https/);
    }
  });

  it("never sees an IPv4 part over 255: the URL parser refuses it, and so does the handler (unparseable URL)", () => {
    expect(URL.canParse("http://256.1.1.1/")).toBe(false);
    expect(refuseInEveryMode(new URL("https://example.com/"))).toBeNull();
  });

  it("public addresses next to the refused ranges pass in open mode", () => {
    for (const url of ["http://9.255.255.255/", "http://11.0.0.0/", "http://172.15.255.255/", "http://172.32.0.0/", "http://1.1.1.1/"]) {
      expectAllowed("open", url);
    }
  });
});

describe("packages mode", () => {
  it.each([
    "https://registry.npmjs.org/",
    "https://pypi.org/simple/requests/",
    "https://files.pythonhosted.org/packages/x.whl",
    "http://deb.debian.org/debian/dists/trixie/InRelease",
    "https://github.com/octocat/Hello-World/archive/refs/heads/master.zip",
    "https://codeload.github.com/octocat/Hello-World/zip/master",
    "https://objects.githubusercontent.com/x",
  ])("allows GET and HEAD to %s", (url) => {
    expectAllowed("packages", url, "GET");
    expectAllowed("packages", url, "HEAD");
    expectAllowed("packages", url, "get");
  });

  it("refuses every method that could carry data out, on every listed host", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expectRefused("packages", "https://registry.npmjs.org/some-package", /packages mode allows GET and HEAD/, method);
      expectRefused("packages", "https://pypi.org/legacy/", /packages mode allows GET and HEAD/, method);
    }
  });

  it("refuses hosts near the list", () => {
    for (const url of ["https://npmjs.org/", "https://www.npmjs.com/", "https://gist.github.com/", "https://api.github.com/repos/x/y", "https://raw.githubusercontent.com/x"]) {
      expectRefused("packages", url, /not on the packages list/);
    }
  });

  it("refuses git push in every spelling, even on a GET", () => {
    expectRefused("packages", "https://github.com/a/b/info/refs?service=git-upload-pack&service=git-receive-pack", /git push/);
    expectRefused("packages", "https://github.com/a/b.git/git-receive-pack", /git push/, "GET");
    expectRefused("packages", "https://codeload.github.com/a/b/git-receive-pack", /git push/);
  });

  it("allows the fetch POST only on github.com, with the git media type, the right path and no query", () => {
    const pack = "https://github.com/octocat/Hello-World/git-upload-pack";
    expectAllowed("packages", pack, "POST", `${UPLOAD_PACK_TYPE}; charset=utf-8`);
    expectAllowed("packages", pack, "POST", UPLOAD_PACK_TYPE.toUpperCase());
    expectRefused("packages", pack, /POST only for git fetch/, "POST", null);
    expectRefused("packages", pack, /POST only for git fetch/, "POST", "application/json");
    expectRefused("packages", `${pack}?x=1`, /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
    expectRefused("packages", "https://codeload.github.com/octocat/Hello-World/git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
    expectRefused("packages", "https://github.com/octocat/git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
    expectRefused("packages", "https://github.com/a/b/c/git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
    expectRefused("packages", "https://github.com/-bad/repo/git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
  });

  it("cannot be walked out of a repo with dot segments, which the URL parser removes first", () => {
    expectRefused("packages", "https://github.com/a/b/../git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
    expectRefused("packages", "https://github.com/a/%2e%2e/git-upload-pack", /POST only for git fetch/, "POST", UPLOAD_PACK_TYPE);
  });
});

describe("open mode", () => {
  it("allows any public host and method, git push included", () => {
    expectAllowed("open", "https://api.example.com/upload", "POST", "application/json");
    expectAllowed("open", "https://github.com/a/b.git/git-receive-pack", "POST", "application/x-git-receive-pack-request");
  });
});

describe("normalizeHost", () => {
  it("lower-cases and drops trailing dots", () => {
    expect(normalizeHost("Example.COM..")).toBe("example.com");
    expect(normalizeHost("example.com")).toBe("example.com");
  });
});

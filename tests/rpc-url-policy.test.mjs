import assert from "node:assert/strict";
import test from "node:test";

import {
  assertRpcEndpointUrl,
  isLoopbackRpcHost,
  RpcEndpointUrlError,
} from "../dist/stellar/rpc-url-policy.js";

function expectProblem(url, problem, options) {
  assert.throws(
    () => assertRpcEndpointUrl(url, "STELLAR_RPC_URL", options),
    (err) => {
      assert(err instanceof RpcEndpointUrlError);
      assert.equal(err.problem, problem);
      assert.equal(err.configKey, "STELLAR_RPC_URL");
      assert(!err.message.includes("rpc.example.invalid"));
      assert(!err.message.includes(url));
      return true;
    },
  );
}

test("rpc url policy accepts https remote URLs", () => {
  const urls = [
    "https://soroban-testnet.stellar.org",
    "https://rpc.example.invalid:8443/soroban/rpc",
  ];
  for (const url of urls) {
    assert.equal(assertRpcEndpointUrl(url, "STELLAR_RPC_URL"), url);
  }
});

test("rpc url policy accepts plain http on loopback hosts by default", () => {
  for (const url of [
    "http://localhost:8000/rpc",
    "http://127.0.0.1:8420",
    "http://127.10.20.30:8000",
    "http://[::1]:8000/rpc",
  ]) {
    assert.equal(assertRpcEndpointUrl(url, "STELLAR_RPC_URL"), url);
  }
  assert.equal(isLoopbackRpcHost("localhost"), true);
  assert.equal(isLoopbackRpcHost("rpc.example.invalid"), false);
});

test("rpc url policy rejects plain http to remote hosts by default", () => {
  expectProblem("http://rpc.example.invalid/rpc", "insecure-http");
  expectProblem("http://203.0.113.10:8000", "insecure-http");
  expectProblem("http://[2001:db8::1]:8000", "insecure-http");
});

test("rpc url policy allows remote plain http only with explicit opt-in", () => {
  const url = "http://10.0.0.5:8000/rpc";
  assert.equal(
    assertRpcEndpointUrl(url, "STELLAR_RPC_URL", { allowInsecureHttp: true }),
    url,
  );
});

test("rpc url policy keeps malformed, non-http and credential URL boundaries", () => {
  expectProblem("not-a-url-secret-value", "invalid-url");
  expectProblem("ftp://rpc.example.invalid", "unsupported-protocol");
  expectProblem("https://alice:example-pass@rpc.example.invalid", "embedded-credentials");
  expectProblem(
    "http://alice:example-pass@10.0.0.5:8000",
    "embedded-credentials",
    { allowInsecureHttp: true },
  );
});

test("rpc url policy can be relaxed for non-RPC http(s) settings", () => {
  const url = "http://horizon.example.invalid";
  assert.equal(
    assertRpcEndpointUrl(url, "STELLAR_HORIZON_URL", { requireHttps: false }),
    url,
  );
});

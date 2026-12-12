// Offline browser contract tests. Never send a request to the storage service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFiles, link, problem, publisher, prepareArt } from "../src/v2launchArt.js";
import { uploadHeaders, uploadProject } from "../src/projectUpload.js";

const site = "https://leanclient.app";
const gateway = "https://gateway.pinata.cloud/ipfs/";
const uri = gateway + "bafybei" + "a".repeat(52);
const image = gateway + "bafkrei" + "b".repeat(52);
const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==","base64");
const fields = { name:"Local test", symbol:"TEST", description:"Artwork", website:"", twitter:"", telegram:"" };
const body = { ...fields, image:"data:image/gif;base64,"+bytes.toString("base64") };

test("normalizes handles and rejects unexpected links and source files", async () => {
  assert.equal(link("@example","twitter"),"https://x.com/example");
  assert.equal(link("@example","telegram"),"https://t.me/example");
  assert.equal(link("example.org"),"https://example.org");
  assert.equal(problem(fields),"");
  for (const website of ["http://example.org", "https://user@example.org", "https://localhost", "https://example.org/?token=x"]) {
    assert.ok(problem({...fields,website}));
  }
  assert.ok(problem({...fields,twitter:"https://x.com.example.org/user"}));
  for (const file of [{type:"image/png",size:10000001},{type:"image/svg+xml",size:100}]) await assert.rejects(prepareArt(file),/Choose a PNG/);
});

test("does not publish on missing or declined upload approval, or accept invented addresses", async () => {
  let sent = 0;
  await assert.rejects(uploadHeaders(body,{},site),/hosted metadata/);
  await assert.rejects(uploadProject(body,async()=>{throw Error("declined");},async()=>sent++,site),/declined/);
  assert.equal(sent,0);
  for (const invalid of [{uri,image:uri},{image,uri:"https://example.org/metadata.json"},{uri,image:image+"?t=q"}])
    await assert.rejects(uploadProject(body,async()=>({}),async()=>Response.json(invalid),site),/IPFS addresses/);
  await assert.rejects(checkFiles("https://example.org/untrusted",null,async()=>sent++),/single file CID/);
  assert.equal(sent,0);
});

test("checks both IPFS files, retries gateway failures and reuses an upload after a failed readback", async t => {
  const before = globalThis.location;
  globalThis.location = {origin:site};
  t.after(()=>{ if (before) globalThis.location=before; else delete globalThis.location; });
  const publish = publisher();
  let uploads = 0, signatures = 0, wrongArt = true, wrongName = false, fallback = false;
  const sign = async doc => { assert.deepEqual(doc,body); signatures++; return {}; };
  const request = async (url,options) => {
    assert.equal(options.credentials,"omit");
    if (url === "https://launch.leanclient.app/project") {
      uploads++;
      assert.equal(options.method,"POST");
      assert.deepEqual(JSON.parse(options.body),body);
      return Response.json({uri,image});
    }
    if (url === uri) return new Response("",{status:503});
    if (url === uri.replace("gateway.pinata.cloud","ipfs.io")) {
      fallback = true;
      return Response.json({...fields, name:wrongName?"Changed":fields.name, image});
    }
    assert.equal(url,image);
    return new Response(wrongArt ? "broken" : bytes);
  };
  await assert.rejects(publish(body,sign,()=>true,request),/image differs/);
  wrongArt=false;
  wrongName=true;
  await assert.rejects(publish(body,sign,()=>true,request),/details differ/);
  wrongName=false;
  assert.deepEqual(await publish(body,sign,()=>true,request),{uri,image});
  assert(fallback);
  assert.equal(signatures,1);
  assert.equal(uploads,1);
});

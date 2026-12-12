// Fetch only the public gateway paths for immutable IPFS references. A creator
// can also provide an existing IPFS file without signing an upload message.
import { pinned, uploadProject } from "./projectUpload.js";
const gateway = "https://gateway.pinata.cloud/ipfs/";
const gateways = [gateway, "https://ipfs.io/ipfs/", "https://dweb.link/ipfs/"];
export const asIpfs = input => {
  if (typeof input !== "string") return "";
  const value = input.replace(/^(?:ipfs:\/\/(?:ipfs\/)?|https:\/\/(?:ipfs\.io|dweb\.link)\/ipfs\/)/, gateway);
  return pinned(value) ? value : "";
};

export function link(raw, kind) {
  const value = raw.trim();
  if (kind === "twitter" && /^@?[a-z0-9_]{1,15}$/i.test(value)) return "https://x.com/" + value.replace(/^@/, "");
  if (kind === "telegram" && /^@?[a-z0-9_]{3,32}$/i.test(value)) return "https://t.me/" + value.replace(/^@/, "");
  return !value || /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : "https://" + value;
}

export function problem(f) {
  if (/[\s"\\/]/.test(f.symbol)) return "Remove spaces or slashes from the ticker";
  if ([f.name, f.symbol, f.description].some(t => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(t))) return "Use plain text for the token details";
  if (f.description.length > 500) return "Keep the description under 501 characters";
  for (const kind of ["website", "twitter", "telegram"]) {
    if (!f[kind]) continue;
    try {
      const u = new URL(f[kind]), host = u.hostname.replace(/^www\./,"");
      if (f[kind].length > 200 || !/^https:\/\//.test(f[kind]) || /[\s"<>\\]/.test(f[kind]) ||
          !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host) ||
          /\.(?:test|internal|local|localhost|lan|home|arpa|onion|invalid)$/.test(host) ||
          u.username || u.password || u.port ||
          [...u.searchParams.keys()].some(k => /^(?:api[-_]?key|access[-_]?token|token|password|secret|signature)$/i.test(k))) throw Error();
      if (kind === "twitter" && !["x.com","twitter.com"].includes(host)) throw Error();
      if (kind === "telegram" && host !== "t.me") throw Error();
    } catch {
      return kind === "twitter" ? "Use an X handle or x.com link" : kind === "telegram" ?
        "Use a Telegram handle or t.me link" : "Use a public HTTPS website";
    }
  }
  return "";
}

async function read(ipfs, max, request) {
  for (const base of gateways) {
    try {
      const response = await request(base + ipfs.slice(gateway.length), {
        credentials:"omit", referrerPolicy:"no-referrer", signal:AbortSignal.timeout(5500),
      });
      if (!response.ok || Number(response.headers.get("content-length")) > max) {
        await response.body?.cancel();
        continue;
      }
      const reader = response.body.getReader();
      const out = new Uint8Array(max);
      let n = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out.set(value, n);
          n += value.length;
        }
        if (n) return out.subarray(0,n);
      } finally { await reader.cancel().catch(() => {}); }
    } catch { /* Allow gateways time to propagate new pins. */ }
  }
  throw Error("IPFS files are not available yet. Wait a moment and retry.");
}

export async function readDocument(address, request=fetch) {
  const ipfs=asIpfs(address);
  if(!ipfs)throw Error("Invalid IPFS document address.");
  const data=await read(ipfs,65536,request);
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data));
}

export async function checkFiles(address, expected = null, request = fetch) {
  const uri = asIpfs(address);
  if (!uri) throw Error("Use an IPFS metadata link with a single file CID.");
  const doc = await readDocument(uri, request);
  const image = asIpfs(doc?.image);
  if (!image || image === uri || !doc.name || !doc.symbol) throw Error("Use metadata JSON with a name, ticker and IPFS image.");
  const fields = { name:doc.name, symbol:doc.symbol, description:doc.description ?? "",
    website:doc.website ?? doc.external_url ?? "", twitter:doc.twitter ?? "", telegram:doc.telegram ?? "" };
  if (!Object.values(fields).every(v => typeof v === "string" && v === v.trim()) || problem(fields)) {
    throw Error("Check the public metadata and social links.");
  }
  if (expected && (expected.image !== image || Object.keys(fields).some(k => expected[k] !== fields[k]))) {
    throw Error("The published token details differ from the preview.");
  }
  const bytes = await read(image, 1_000_000, request);
  if (expected?.art) {
    const raw = atob(expected.art.split(",")[1]);
    if (raw.length !== bytes.length || !bytes.every((b,i) => raw.charCodeAt(i) === b)) {
      throw Error("The published image differs from the preview.");
    }
  }
  return { uri, image, fields, bytes };
}

export function publisher() {
  let saved;
  return async (body, sign, unchanged, request = fetch) => {
    const key = JSON.stringify(body);
    if (!unchanged()) throw Error("The token details changed. Review again.");
    if (key !== saved?.key) {
      const result = await uploadProject(body, async (...args) => {
        const approval = await sign(...args);
        if (!unchanged()) throw Error("The token details changed. Review again.");
        return approval;
      }, request);
      saved = { key, result };
    }
    const { uri, image } = saved.result;
    await checkFiles(uri, { ...body, image, art: body.image }, request);
    if (!unchanged()) throw Error("The token details changed. Review again.");
    return { uri, image };
  };
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(Error("We couldn't read this file. Choose another image."));
    reader.readAsDataURL(file);
  });
}
const canvas = () => Object.assign(document.createElement("canvas"), {width: 512, height: 512});
export async function prepareArt(file) {
  if (!file?.size || file.size > 10_000_000 || !["image/png","image/jpeg","image/webp","image/gif"].includes(file.type))
    throw Error("Choose a PNG, JPEG, WebP or GIF up to 10 MB.");
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (!width || !height || width * height > 32_000_000) throw Error();
    if (file.type === "image/gif") {
      if (file.size > 1_000_000 || width > 4096 || height > 4096) throw Error("Choose a GIF under 1 MB and up to 4096 pixels wide and tall.");
      return await readFile(file);
    }
    // Strip private EXIF, preserve proportions and keep the whole logo visible.
    const c = canvas(), ctx = c.getContext("2d");
    const factor = Math.min(512 / width, 512 / height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, (512-width*factor)/2, (512-height*factor)/2, width*factor, height*factor);
    const png = c.toDataURL("image/png");
    if (png.startsWith("data:image/png;") && png.length < 1_310_000) return png;
    const webp = c.toDataURL("image/webp", 0.94);
    if (webp.startsWith("data:image/webp;") && webp.length < 1_310_000) return webp;
    throw Error();
  } catch (e) {
    if (e?.message?.startsWith("Choose a GIF")) throw e;
    throw Error("We couldn't open this image. Try a smaller PNG or JPEG.");
  } finally { bitmap?.close(); }
}

export function imageEditor(render) {
  const $ = id => document.getElementById(id);
  const fieldIds = {name:"lName",symbol:"lSymbol",description:"lDesc",website:"lWeb",twitter:"lX",telegram:"lTg"};
  let image = null, hosted = null, revision = 0;
  const select = (url, status = "", source = null) => {
    image = url;
    hosted = source;
    $("lPreview").outerHTML = '<span class="ph" id="lPreview">+</span>';
    if (url) {
      const img = new Image();
      img.src = url; img.alt = "Selected token image"; img.id = "lPreview";
      img.style.objectFit = "contain";
      $("lPreview").replaceWith(img);
    }
    $("lArtLabel").textContent = url ? "Change image" : "Choose or drop an image";
    $("lArtNotice").textContent = status;
    $("lRemove").hidden = !url;
    $("lImage").value = "";
    for (const [key,id] of Object.entries(fieldIds)) {
      $(id).readOnly = !!source;
      if (source) $(id).value = source.fields[key];
    }
  };
  function reset() {
    revision++;
    select(null);
    $("lUri").value = "";
    $("lHosted").open = false;
  }
  async function change(file, uri) {
    const seq = ++revision;
    select(null, file ? "Preparing preview…" : "Checking the metadata and image…");
    render();
    try {
      let source;
      if (uri) {
        source = await checkFiles(uri);
        const bytes = source.bytes;
        const type = ({137:"png",255:"jpeg",71:"gif",82:"webp"})[bytes[0]];
        if (!type) throw Error("Use a PNG, JPEG, GIF or WebP image.");
        file = new Blob([bytes],{type:"image/"+type});
      }
      const preview = await prepareArt(file);
      if (seq !== revision) return;
      select(preview, uri ? "IPFS file checked. Remove it to edit the token details." :
        "Preview ready. A wallet message publishes these files to IPFS after review.", source);
      if (!uri) $("lUri").value = "";
    } catch (e) {
      if (seq !== revision) return;
      select(null, e.message);
    }
    render();
  }
  $("lImage").onchange = e => { if (e.target.files[0]) change(e.target.files[0]); };
  $("lDrop").ondragover = e => { e.preventDefault(); $("lDrop").classList.add("over"); };
  $("lDrop").ondragleave = () => $("lDrop").classList.remove("over");
  $("lDrop").ondrop = e => {
    e.preventDefault(); $("lDrop").classList.remove("over");
    if (e.dataTransfer?.files?.[0]) change(e.dataTransfer.files[0]);
  };
  $("lRemove").onclick = () => { reset(); render(); };
  $("lUri").oninput = () => {
    revision++;
    if (hosted) select(null, "Check the new IPFS link to continue.");
    render();
  };
  $("lCheckUri").onclick = () => {
    const value = $("lUri").value.trim();
    if (value) change(null, value);
    else $("lArtNotice").textContent = "Enter the address of the IPFS metadata file.";
  };
  return { get image(){ return image; }, get hosted(){ return hosted; }, reset };
}

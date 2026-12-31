
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

const API = "https://api.github.com";

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function ghHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "HTML-TOOL-PRO"
  };
}

function getConfig(env) {
  if (!env.GH_OWNER || !env.GH_REPO ||
      !env.GH_BRANCH || !env.GITHUB_TOKEN) {
    throw new Error("Cloudflare GitHub settings are missing.");
  }

  return {
    owner: env.GH_OWNER,
    repo: env.GH_REPO,
    branch: env.GH_BRANCH
  };
}

function validId(id) {
  return typeof id === "string" &&
    /^[a-f0-9-]{1,64}$/i.test(id);
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + 8192)
    );
  }
  return btoa(binary);
}

async function uploadFile(env, path, bytes) {
  const c = getConfig(env);

  const url = `${API}/repos/${c.owner}/${c.repo}/contents/${encodePath(path)}`;

  const r = await fetch(url, {
    method: "PUT",
    headers: {
      ...ghHeaders(env),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: `Upload APK build input ${path}`,
      branch: c.branch,
      content: toBase64(bytes)
    })
  });

  if (!r.ok) {
    throw new Error("GitHub upload failed: " + await r.text());
  }
}

async function startBuild(env, inputs) {
  const c = getConfig(env);

  const url =
    `${API}/repos/${c.owner}/${c.repo}/actions/workflows/build-apk.yml/dispatches`;

  const r = await fetch(url, {
    method: "POST",
    headers: {
      ...ghHeaders(env),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      ref: c.branch,
      inputs
    })
  });

  if (r.status !== 204) {
    throw new Error("Workflow start failed: " + await r.text());
  }
}

async function build(request, env) {
  const form = await request.formData();

  const contentType = String(form.get("content_type") || "html");
  const appType = String(form.get("app_type") || "normal");
  const appName = String(form.get("app_name") || "HTML Viewer");
  const packageName = String(
    form.get("package_name") || "com.jaydeb.htmlviewer"
  );
  const versionName = String(form.get("version_name") || "1.0");

  const websiteUrl = String(form.get("website_url") || "").trim();

  if (!["html", "url", "website_zip"].includes(contentType)) {
    return reply({ error: "Invalid content type." }, 400);
  }

  if (!["normal", "website"].includes(appType)) {
    return reply({ error: "Invalid app type." }, 400);
  }

  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
    return reply({ error: "Invalid package name." }, 400);
  }

  if (contentType === "url" &&
      !/^https?:\/\/.+/i.test(websiteUrl)) {
    return reply({ error: "Website URL is invalid." }, 400);
  }

  const id = crypto.randomUUID();
  const folder = `build-input/${id}`;

  if (contentType === "html") {
    const html = form.get("html");

    if (!html) {
      return reply({ error: "HTML content missing." }, 400);
    }

    const bytes = typeof html === "string"
      ? new TextEncoder().encode(html)
      : new Uint8Array(await html.arrayBuffer());

    if (!bytes.length || bytes.length > 20 * 1024 * 1024) {
      return reply({ error: "HTML file size invalid." }, 400);
    }

    await uploadFile(env, `${folder}/website.html`, bytes);
  }

  if (contentType === "website_zip") {
    const zip = form.get("website_zip") || form.get("file");

    if (!(zip instanceof File) || !zip.size ||
        zip.size > 20 * 1024 * 1024) {
      return reply({ error: "Website ZIP missing or too large." }, 400);
    }

    await uploadFile(
      env,
      `${folder}/website_zip.zip`,
      new Uint8Array(await zip.arrayBuffer())
    );
  }

  const icon = form.get("icon");

  if (icon instanceof File && icon.size > 0) {
    if (icon.size > 5 * 1024 * 1024) {
      return reply({ error: "Icon too large." }, 400);
    }

    const ext = (icon.name.split(".").pop() || "png").toLowerCase();

    if (!["png", "jpg", "jpeg", "webp"].includes(ext)) {
      return reply({ error: "Unsupported icon format." }, 400);
    }

    await uploadFile(
      env,
      `${folder}/icon/icon.${ext}`,
      new Uint8Array(await icon.arrayBuffer())
    );
  }

  await startBuild(env, {
    content_type: contentType,
    app_type: appType,
    app_name: appName.slice(0, 80),
    package_name: packageName,
    version_name: versionName.slice(0, 30),
    build_id: id,
    website_url: contentType === "url" ? websiteUrl : ""
  });

  return reply({
    success: true,
    build_id: id,
    message: "Build started."
  });
}

async function status(request, env) {
  const c = getConfig(env);
  const id = new URL(request.url).searchParams.get("build_id");

  if (!validId(id)) {
    return reply({ error: "Invalid build ID." }, 400);
  }

  const url =
    `${API}/repos/${c.owner}/${c.repo}/actions/workflows/build-apk.yml/runs?branch=${encodeURIComponent(c.branch)}&event=workflow_dispatch&per_page=100`;

  const r = await fetch(url, { headers: ghHeaders(env) });

  if (!r.ok) {
    return reply({ error: "GitHub status request failed." }, 502);
  }

  const data = await r.json();

  const run = (data.workflow_runs || []).find(item =>
    String(item.display_title || "").includes(id)
  );

  if (!run) {
    return reply({
      build_id: id,
      status: "queued",
      conclusion: null
    });
  }

  return reply({
    build_id: id,
    status: run.status,
    conclusion: run.conclusion,
    run_url: run.html_url
  });
}

async function download(request, env) {
  const c = getConfig(env);
  const id = new URL(request.url).searchParams.get("build_id");

  if (!validId(id)) {
    return reply({ error: "Invalid build ID." }, 400);
  }

  const url =
    `${API}/repos/${c.owner}/${c.repo}/releases/tags/apk-${id}`;

  const r = await fetch(url, { headers: ghHeaders(env) });

  if (r.status === 404) {
    return reply({ error: "APK is not ready yet." }, 404);
  }

  if (!r.ok) {
    return reply({ error: "Could not find APK release." }, 502);
  }

  const release = await r.json();
  const asset = (release.assets || []).find(a => a.name === "LT.apk");

  if (!asset) {
    return reply({ error: "LT.apk not found in release." }, 404);
  }

  const apk = await fetch(asset.url, {
    headers: {
      ...ghHeaders(env),
      "Accept": "application/octet-stream"
    },
    redirect: "follow"
  });

  if (!apk.ok) {
    return reply({ error: "APK download failed." }, 502);
  }

  return new Response(apk.body, {
    status: 200,
    headers: {
      ...CORS,
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition":
        `attachment; filename="HTML-TOOL-PRO-${id}.apk"`
    }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      const path = new URL(request.url).pathname;

      if (path === "/api/build" && request.method === "POST") {
        return await build(request, env);
      }

      if (path === "/api/status" && request.method === "GET") {
        return await status(request, env);
      }

      if (path === "/api/download" && request.method === "GET") {
        return await download(request, env);
      }

      return reply({ error: "API route not found." }, 404);

    } catch (error) {
      return reply({
        error: error.message || "Worker error."
      }, 500);
    }
  }
};

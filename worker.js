
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400"
};

const API = "https://api.github.com";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function githubHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "HTML-TOOL-PRO-Worker"
  };
}

function config(env) {
  if (!env.GH_OWNER || !env.GH_REPO ||
      !env.GH_BRANCH || !env.GITHUB_TOKEN) {
    throw new Error("Cloudflare variables or GITHUB_TOKEN are missing.");
  }

  return {
    owner: env.GH_OWNER,
    repo: env.GH_REPO,
    branch: env.GH_BRANCH
  };
}

function validBuildId(id) {
  return typeof id === "string" &&
    /^[a-fA-F0-9-]{1,64}$/.test(id);
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function bytesToBase64(bytes) {
  let result = "";
  const chunkSize = 0x8000;

  for (let i = 0; i < bytes.length; i += chunkSize) {
    result += String.fromCharCode(
      ...bytes.subarray(i, i + chunkSize)
    );
  }

  return btoa(result);
}

async function uploadToGitHub(env, path, bytes) {
  const cfg = config(env);

  const url =
    `${API}/repos/${cfg.owner}/${cfg.repo}/contents/${encodePath(path)}`;

  const response = await fetch(url, {
    method: "PUT",
    headers: {
      ...githubHeaders(env),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: `Add APK build input: ${path}`,
      branch: cfg.branch,
      content: bytesToBase64(bytes)
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `GitHub upload failed (${response.status}): ${detail}`
    );
  }

  return response.json();
}

async function dispatchWorkflow(env, inputs) {
  const cfg = config(env);

  const url =
    `${API}/repos/${cfg.owner}/${cfg.repo}/actions/workflows/build-apk.yml/dispatches`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...githubHeaders(env),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      ref: cfg.branch,
      inputs
    })
  });

  if (response.status !== 204) {
    const detail = await response.text();
    throw new Error(
      `GitHub workflow dispatch failed (${response.status}): ${detail}`
    );
  }
}

async function handleBuild(request, env) {
  const cfg = config(env);
  const form = await request.formData();

  const contentType = String(form.get("content_type") || "html");
  const appType = String(form.get("app_type") || "normal");
  const appName = String(form.get("app_name") || "HTML Viewer");
  const packageName = String(
    form.get("package_name") || "com.jaydeb.htmlviewer"
  );
  const versionName = String(form.get("version_name") || "1.0.0");
  const websiteUrl = String(form.get("website_url") || "").trim();

  if (!["html", "url", "website_zip"].includes(contentType)) {
    return json({ error: "Invalid content_type." }, 400);
  }

  if (!["normal", "website"].includes(appType)) {
    return json({ error: "Invalid app_type." }, 400);
  }

  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
    return json({ error: "Invalid package name." }, 400);
  }

  if (contentType === "url" &&
      !/^https?:\/\/.+/i.test(websiteUrl)) {
    return json({ error: "A valid website URL is required." }, 400);
  }

  const buildId = crypto.randomUUID();
  const basePath = `build-input/${buildId}`;

  if (contentType === "html") {
    const htmlValue = form.get("html");

    if (!htmlValue) {
      return json({ error: "HTML content is missing." }, 400);
    }

    let htmlBytes;

    if (typeof htmlValue === "string") {
      htmlBytes = new TextEncoder().encode(htmlValue);
    } else if (htmlValue instanceof File) {
      htmlBytes = new Uint8Array(await htmlValue.arrayBuffer());
    } else {
      return json({ error: "Invalid HTML input." }, 400);
    }

    if (htmlBytes.length === 0 || htmlBytes.length > 20 * 1024 * 1024) {
      return json({ error: "HTML file is empty or exceeds 20 MB." }, 400);
    }

    await uploadToGitHub(
      env,
      `${basePath}/website.html`,
      htmlBytes
    );
  }

  if (contentType === "website_zip") {
    const zipFile =
      form.get("website_zip") || form.get("file");

    if (!(zipFile instanceof File)) {
      return json({ error: "Website ZIP file is missing." }, 400);
    }

    if (zipFile.size === 0 || zipFile.size > 20 * 1024 * 1024) {
      return json({ error: "ZIP file is empty or exceeds 20 MB." }, 400);
    }

    const zipBytes = new Uint8Array(await zipFile.arrayBuffer());

    await uploadToGitHub(
      env,
      `${basePath}/website_zip.zip`,
      zipBytes
    );
  }

  const icon = form.get("icon");

  if (icon instanceof File && icon.size > 0) {
    if (icon.size > 5 * 1024 * 1024) {
      return json({ error: "Icon exceeds 5 MB." }, 400);
    }

    const extension =
      (icon.name.split(".").pop() || "png").toLowerCase();

    if (!["png", "jpg", "jpeg", "webp"].includes(extension)) {
      return json({ error: "Unsupported icon format." }, 400);
    }

    const iconBytes = new Uint8Array(await icon.arrayBuffer());

    await uploadToGitHub(
      env,
      `${basePath}/icon/icon.${extension}`,
      iconBytes
    );
  }

  await dispatchWorkflow(env, {
    content_type: contentType,
    app_type: appType,
    app_name: appName.slice(0, 80),
    package_name: packageName,
    version_name: versionName.slice(0, 30),
    build_id: buildId,
    website_url: contentType === "url" ? websiteUrl : ""
  });

  return json({
    success: true,
    build_id: buildId,
    message: "APK build started."
  });
}

async function handleStatus(request, env) {
  const cfg = config(env);
  const url = new URL(request.url);
  const buildId = url.searchParams.get("build_id");

  if (!validBuildId(buildId)) {
    return json({ error: "Invalid build_id." }, 400);
  }

  const endpoint =
    `${API}/repos/${cfg.owner}/${cfg.repo}/actions/workflows/build-apk.yml/runs?branch=${encodeURIComponent(cfg.branch)}&event=workflow_dispatch&per_page=100`;

  const response = await fetch(endpoint, {
    headers: githubHeaders(env)
  });

  if (!response.ok) {
    return json({
      error: "Could not read GitHub build status.",
      details: await response.text()
    }, 502);
  }

  const data = await response.json();

  const run = (data.workflow_runs || []).find(item =>
    String(item.display_title || "").includes(buildId)
  );

  if (!run) {
    return json({
      build_id: buildId,
      status: "queued",
      conclusion: null,
      message: "Waiting for GitHub Actions to start."
    });
  }

  return json({
    build_id: buildId,
    status: run.status,
    conclusion: run.conclusion,
    run_url: run.html_url
  });
}

async function handleDownload(request, env) {
  const cfg = config(env);
  const url = new URL(request.url);
  const buildId = url.searchParams.get("build_id");

  if (!validBuildId(buildId)) {
    return json({ error: "Invalid build_id." }, 400);
  }

  const releaseUrl =
    `${API}/repos/${cfg.owner}/${cfg.repo}/releases/tags/apk-${buildId}`;

  const releaseResponse = await fetch(releaseUrl, {
    headers: githubHeaders(env)
  });

  if (releaseResponse.status === 404) {
    return json({
      error: "APK release is not ready yet."
    }, 404);
  }

  if (!releaseResponse.ok) {
    return json({
      error: "Could not find APK release.",
      details: await releaseResponse.text()
    }, 502);
  }

  const release = await releaseResponse.json();

  const asset = (release.assets || []).find(item =>
    item.name === "LT.apk"
  );

  if (!asset) {
    return json({ error: "LT.apk asset not found." }, 404);
  }

  const apkResponse = await fetch(asset.url, {
    headers: {
      ...githubHeaders(env),
      "Accept": "application/octet-stream"
    },
    redirect: "follow"
  });

  if (!apkResponse.ok) {
    return json({
      error: "Could not download APK from GitHub.",
      details: await apkResponse.text()
    }, 502);
  }

  return new Response(apkResponse.body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition":
        `attachment; filename="HTML-TOOL-PRO-${buildId}.apk"`,
      "Cache-Control": "no-store"
    }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      });
    }

    try {
      const url = new URL(request.url);

      if (url.pathname === "/api/build" && request.method === "POST") {
        return await handleBuild(request, env);
      }

      if (url.pathname === "/api/status" && request.method === "GET") {
        return await handleStatus(request, env);
      }

      if (url.pathname === "/api/download" && request.method === "GET") {
        return await handleDownload(request, env);
      }

      return json({ error: "API route not found." }, 404);

    } catch (error) {
      return json({
        error: error.message || "Internal Worker error."
      }, 500);
    }
  }
};

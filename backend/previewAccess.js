const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const express = require("express");

const cookieName = "__Host-aot-preview";
const digest = value => createHash("sha256").update(value).digest();
const matches = (actual, expected) => timingSafeEqual(digest(actual), digest(expected));

function createPreviewAccess(password) {
  if (!password || password.length < 32) {
    throw new Error("Set PREVIEW_PASSWORD to a random secret of at least 32 characters");
  }

  const token = createHmac("sha256", password).update("aot-preview-session-v1").digest("hex");
  const isSignedIn = req => (req.headers.cookie || "").split(";").some(cookie => {
    const [name, value] = cookie.trim().split("=", 2);
    return name === cookieName && matches(value || "", token);
  });

  const login = (res, failed = false) => {
    res.set("Cache-Control", "no-store");
    res.status(failed ? 401 : 200).type("html").send(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>AOT Connect private preview</title>
<main><h1>AOT Connect private preview</h1>
${failed ? '<p role="alert">Incorrect preview password.</p>' : ''}
<form method="post" action="/preview-access">
<label>Preview password <input name="password" type="password" required></label>
<button type="submit">Open preview</button>
</form></main></html>`);
  };

  const install = app => {
    app.get("/healthz", (_req, res) => res.sendStatus(200));
    app.get("/preview-access", (_req, res) => login(res));
    app.post("/preview-access", express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
      if (typeof req.body.password !== "string" || !matches(req.body.password, password)) {
        return login(res, true);
      }

      res.cookie(cookieName, token, { httpOnly: true, secure: true, sameSite: "strict", maxAge: 8 * 60 * 60 * 1000, path: "/" });
      return res.redirect(303, "/");
    });

    app.use((req, res, next) => {
      res.set("Cache-Control", "no-store");
      if (isSignedIn(req)) return next();
      if (req.method === "GET" && req.path === "/") return res.redirect("/preview-access");
      return res.sendStatus(401);
    });
  };

  return { install, isSignedIn };
}

module.exports = { createPreviewAccess };

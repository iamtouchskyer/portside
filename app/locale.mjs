import { messages } from "./messages.mjs";

export let language = "zh-CN";

export function setLanguage(next) {
  language = next === "en" ? "en" : "zh-CN";
}

export function t(key, values = {}) {
  const message = messages[key]?.[language === "en" ? 1 : 0] ?? key;
  if (typeof message === "function") return message(values);
  return message.replace(/\{(\w+)\}/g, (original, name) => String(values[name] ?? original));
}

export function ipcMessage(error) {
  return error.message.replace(/^Error invoking remote method 'portside:[^']+': Error: /, "");
}

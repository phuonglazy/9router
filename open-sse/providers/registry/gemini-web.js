const geminiWebProvider = {
  id: "gemini-web",
  priority: 220,
  alias: "gemini-web",
  aliases: [
    "gweb",
  ],
  uiAlias: "gemini-web",
  display: {
    name: "Gemini Web",
    icon: "auto_awesome",
    color: "#4285F4",
    textIcon: "GW",
    website: "https://gemini.google.com",
  },
  category: "webCookie",
  authType: "cookie",
  serviceKinds: ["llm", "image"],
  passthroughModels: true,
  features: {
    usage: true,
    usageCookie: true,
  },
  authHint:
    "Use Login via Browser or paste your Cookie header, __Secure-1PSID value, or JSON cookie export (auth_Gemini.json / Cookie-Editor) from gemini.google.com",
  transport: {
    baseUrl: "https://gemini.google.com/app",
    format: "openai",
    authType: "cookie",
  },
  models: [
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", supportsReasoning: true },
    { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)", supportsReasoning: true },
    { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)", supportsReasoning: true },
    { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)", supportsReasoning: true },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", supportsReasoning: true },
    { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)", supportsReasoning: true },
    { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", supportsReasoning: true },
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", supportsReasoning: true },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", supportsReasoning: true },
    { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)", supportsReasoning: true },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)", supportsReasoning: true },
    { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)", supportsReasoning: true },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", supportsReasoning: true },
    { id: "gemini-3.8-pro", name: "Gemini 3.8 Pro", supportsReasoning: true },
    { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash", supportsReasoning: true },
    { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", supportsReasoning: true },
    { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", supportsReasoning: true },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite", supportsReasoning: true },
    { id: "gemini-image", name: "Gemini Image (web)", params: ["n", "size"], kind: "image" },
  ],
};

export default geminiWebProvider;

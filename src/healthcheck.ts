export async function pingHealthcheck(url: string | undefined, status: "success" | "failure", fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!url) {
    return true;
  }
  const suffix = status === "success" ? "" : "/fail";
  try {
    const response = await fetcher(`${url}${suffix}`, { method: "GET" });
    return response.ok;
  } catch {
    return false;
  }
}

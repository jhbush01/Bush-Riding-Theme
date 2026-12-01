/* GPX download for the route card's Download GPX button. No email step: the
   file just downloads (Dec 2026, owner's call — the old sign-up gate was
   removed).

   Fetched as a blob and saved through a same-origin object URL, because the
   files live on the Worker (another origin): a cross-origin <a download> is
   ignored, and iOS Safari then navigates to the file and strands the rider on
   a preview screen. If the fetch fails, the file opens in a new tab instead. */
export async function downloadGpx(route) {
  try {
    const res = await fetch(route.gpx_url);
    if (!res.ok) throw new Error("gpx fetch " + res.status);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = route.id + ".gpx";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) {
    window.open(route.gpx_url, "_blank", "noopener");
  }
}

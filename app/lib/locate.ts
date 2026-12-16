// The visitor's position from the browser, for the "near me" buttons. The browser asks
// permission the first time. Rejects with a message to show when it can't be had.
export function locateVisitor(): Promise<{ lat: number; lng: number }> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      reject(new Error("Your browser can't share its location."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => reject(new Error(err.code === err.PERMISSION_DENIED
        ? "Location access was blocked. Allow it in your browser to find stores near you."
        : "Couldn't find your location. Try again, or search for a place.")),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  });
}

// "/travel?near=41.481,-81.798": rounded to about 100 m, plenty for a 100 km search
// without pinpointing anyone
export const nearUrl = ({ lat, lng }: { lat: number; lng: number }) => `/travel?near=${lat.toFixed(3)},${lng.toFixed(3)}`;

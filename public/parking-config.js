// ------------------------------------------------------------------
// The one parking shown on the map. Change it here and both pages
// (the map and the parking view) pick up the new values.
//
// To move the parking: open https://www.openstreetmap.org, right-click
// the place you want, choose "Show address", and copy the two numbers
// (latitude, longitude) into lat and lng below.
// ------------------------------------------------------------------
window.PARKING_CONFIG = {
  name: 'Smart Parking: Republic Square',
  address: 'Republic Square, Almaty',
  lat: 43.2383,
  lng: 76.9453,
 
  // how the map opens: centre of Almaty and the zoom level (higher = closer)
  mapCenter: [43.2383, 76.9453],
  mapZoom: 14,
};
 
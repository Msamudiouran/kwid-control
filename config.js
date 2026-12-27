/**
 * Parámetros base de Kwid Control y configuración opcional de Firebase.
 * En modo local los PINes se crean en pantalla y se guardan con hash SHA-256.
 * Nunca escribas contraseñas reales en este archivo.
 */
export const DEFAULT_CONFIG = {
  vehicle: {
    id: 'kwid-2022',
    name: 'Renault Kwid 2022',
    plate: 'POR-DEFINIR',
    driverName: 'Tío de mi pareja',
    initialOdometer: 45000,
    fuelPricePerGallon: 16251,
    tankGallons: 10,
    fuelSegments: 8,
    picoYPlacaDay: 4, // 0=Dom, 1=Lun, 2=Mar, 3=Mié, 4=Jue, 5=Vie, 6=Sáb
    trialStartDate: '2026-12-26',
    trialDurationDays: 30,
    targetDailyRate: 70000,
  },
  monthlyCosts: {
    soat: 37000,
    tax: 49000,
    insurance: 150000,
    rtm: 30000,
    oilFilters: 140000,
    tiresBrakes: 260000,
    gps: 35000,
    creditInstallment: 0,
    depreciationReserve: 0,
  },
  rates: [
    { id: 'rate-initial', effectiveFrom: '2026-12-01', dailyRate: 60000, note: 'Tarifa temporal de adaptación' },
  ],
  alerts: {
    nextOilOdometer: 53000,
    oilIntervalKm: 8000,
    nextBrakesOdometer: 60000,
    brakesIntervalKm: 15000,
    soatDueDate: '2027-06-30',
    insuranceDueDate: '2027-06-30',
    taxDueDate: '2027-07-15',
    rtmDueDate: '2028-05-19',
  },
};

export const FIREBASE_CONFIG = {
  sdkVersion: '10.14.1',
  vehicleId: 'kwid-2022',
  ownerUid: 'pBHGQFVI0XNhYinUB3u31GaFAQ02',
  driverUid: '9m7TeM8kF4hDie8pzERoUQ0a6WG2',
  apiKey: 'AIzaSyCIl-tzY0opuTTW6B-EF2Fd0C4hzOjo5Pw',
  authDomain: 'kwid-control-26eac.firebaseapp.com',
  databaseURL: 'https://kwid-control-26eac-default-rtdb.firebaseio.com',
  projectId: 'kwid-control-26eac',
  storageBucket: 'kwid-control-26eac.firebasestorage.app',
  messagingSenderId: '765718840245',
  appId: '1:765718840245:web:035b86ea301a8a8da38ffc',
};

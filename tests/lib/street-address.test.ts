import { describe, it, expect } from 'vitest';
import { splitStreetAddress } from '~/lib/street-address';

describe('splitStreetAddress', () => {
  it.each([
    // House number first
    ['Blue Owl Workshop 124 NW Canal St, Suite 1', 'Blue Owl Workshop', '124 NW Canal St, Suite 1'],
    ['Mildblend Supply Co. 1342 N Milwaukee Ave', 'Mildblend Supply Co.', '1342 N Milwaukee Ave'],
    ['Rivet and Hide – London 11-12 Old Burlington Street', 'Rivet and Hide – London', '11-12 Old Burlington Street'],
    ['Division Road 536 1st Ave S', 'Division Road', '536 1st Ave S'],
    ['Pronto Original – Siam Square Soi 2 230 Siam Square Soi 2', 'Pronto Original – Siam Square Soi 2', '230 Siam Square Soi 2'],
    // Street word, then the number
    ['Burg & Schild Rosa-Luxemburg-Straße 3', 'Burg & Schild', 'Rosa-Luxemburg-Straße 3'],
    ['FIFTY EIGHT.S Kronberger Str. 19', 'FIFTY EIGHT.S', 'Kronberger Str. 19'],
    ['De Rode Winkel Lange Elisabethstraat 13', 'De Rode Winkel', 'Lange Elisabethstraat 13'],
    ['Gothenburg Manufaktur Tredje Långgatan 3', 'Gothenburg Manufaktur', 'Tredje Långgatan 3'],
    ['Zefear Bankovsky Lane 6', 'Zefear', 'Bankovsky Lane 6'],
    // Romance street prefixes
    ['Actuel B 7 Rue Joseph Vernet', 'Actuel B', '7 Rue Joseph Vernet'],
    ['Casa Denim – Juárez Calle Marsella 70', 'Casa Denim – Juárez', 'Calle Marsella 70'],
    ['Redcast Heritage Co. C. del Limón, 3', 'Redcast Heritage Co.', 'C. del Limón, 3'],
    ['12 Pulgadas Carrer de Durán i Bas 1', '12 Pulgadas', 'Carrer de Durán i Bas 1'],
  ])('splits %j', (input, name, address) => {
    expect(splitStreetAddress(input)).toEqual({ name, address });
  });

  it.each([
    'Standard & Strange', 'City Workshop Men\'s Supply Co',
    // A bare number may be a branch or part of the name
    'Nolita Shop 247', 'Biotop Tokyo 1', 'Kaight 233', 'Rollers TLV Levontin 1',
    // Street words inside a name, with no address shape
    '42nd Street Shop', 'Main Street Supply', '7th Ave Denim', 'Via Bus Stop',
  ])('leaves %j alone', (input) => {
    expect(splitStreetAddress(input)).toBeNull();
  });
});

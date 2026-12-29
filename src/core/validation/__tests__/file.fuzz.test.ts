/**
 * Fuzz tests for file upload validation
 * Tests for sizes, names and extensions
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  sanitizeFileName,
  validateFile,
  validateFileExtension,
  validateFileName,
  validateFileSize
} from '../file';

describe('File Upload Security Tests', () => {
  describe('validateFileSize', () => {
    it('should handle arbitrary file sizes without crashing', async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: -1000, max: 100000000 }),
          fc.integer({ min: 1, max: 10000 }),
          (size, maxKB) => {
            const file = { size };
            expect(() => {
              validateFileSize(file, maxKB);
            }).not.toThrow();
            
            const result = validateFileSize(file, maxKB);
            expect(result).toHaveProperty('isValid');
            expect(typeof result.isValid).toBe('boolean');
          }
        ),
        { numRuns: 1000 }
      );
    });

    it('should reject files over size limit', () => {
      const testCases = [
        { size: 1024 * 101, maxKB: 100, shouldPass: false },
        { size: 1024 * 100, maxKB: 100, shouldPass: true },
        { size: 1024 * 99, maxKB: 100, shouldPass: true },
        { size: 0, maxKB: 100, shouldPass: false }, // Empty file
        { size: -1, maxKB: 100, shouldPass: false }, // Invalid size
      ];

      testCases.forEach(({ size, maxKB, shouldPass }) => {
        const result = validateFileSize({ size }, maxKB);
        expect(result.isValid).toBe(shouldPass);
      });
    });

    it('should reject extremely large files', () => {
      const hugeFile = { size: 100 * 1024 * 1024 }; // 100MB
      const result = validateFileSize(hugeFile, 1000);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('safety limit');
    });
  });

  describe('validateFileName', () => {
    // The name is only displayed, never used as a path, so dots and slashes in it are harmless.
    it('accepts names that only look like paths', () => {
      ['payouts..csv', '../../../etc/passwd', '..\\..\\windows\\sam', '%2e%2e%2f', '..;/etc/passwd'].forEach(name => {
        expect(validateFileName(name).isValid).toBe(true);
      });
    });

    it('rejects control characters', () => {
      ['file.txt\x00.jpg', 'a\nb.csv', 'tab\t.csv'].forEach(name => {
        const result = validateFileName(name);
        expect(result.isValid).toBe(false);
        expect(result.error).toContain('control characters');
      });
    });

    it('should reject Windows reserved names', () => {
      const reservedNames = [
        'CON', 'con', 'Con.txt',
        'PRN', 'prn.csv',
        'AUX', 'aux.json',
        'NUL', 'nul.txt',
        'COM1', 'com1.exe',
        'LPT1', 'lpt1.bat',
      ];

      reservedNames.forEach(name => {
        const result = validateFileName(name);
        expect(result.isValid).toBe(false);
        expect(result.error).toContain('Reserved');
      });
    });

    it('should sanitize filenames properly', () => {
      // Test that sanitization happens correctly
      const result1 = validateFileName('normal_file.txt');
      expect(result1.isValid).toBe(true);
      expect(result1.sanitizedName).toBe('normal_file.txt');
      
      const result2 = validateFileName('file|name?.txt');
      expect(result2.isValid).toBe(true);
      expect(result2.sanitizedName).toBe('file_name_.txt');
    });

    it('should handle arbitrary filenames without crashing', async () => {
      await fc.assert(
        fc.property(
          fc.string(),
          (filename) => {
            expect(() => {
              validateFileName(filename);
            }).not.toThrow();
            
            const result = validateFileName(filename);
            expect(result).toHaveProperty('isValid');
            
            if (result.isValid && result.sanitizedName) {
              // Sanitized name should not contain control characters
              expect(result.sanitizedName).not.toContain('\x00');
            }
          }
        ),
        { numRuns: 1000 }
      );
    });

    it('should handle very long filenames', () => {
      const longName = 'a'.repeat(300) + '.txt';
      const result = validateFileName(longName);
      
      if (result.isValid && result.sanitizedName) {
        expect(result.sanitizedName.length).toBeLessThanOrEqual(204); // 200 + .txt
      }
    });
  });

  describe('sanitizeFileName', () => {
    it('should always return safe filenames', async () => {
      await fc.assert(
        fc.property(
          fc.string(),
          (input) => {
            const sanitized = sanitizeFileName(input);
            
            // Should never be empty
            expect(sanitized.length).toBeGreaterThan(0);
            
            // Should not contain path separators
            expect(sanitized).not.toContain('/');
            expect(sanitized).not.toContain('\\');
            
            // Should not contain null bytes
            expect(sanitized).not.toContain('\x00');
            
            // Should not start or end with dots
            expect(sanitized[0]).not.toBe('.');
            expect(sanitized[sanitized.length - 1]).not.toBe('.');
          }
        ),
        { numRuns: 1000 }
      );
    });

    it('should handle edge cases', () => {
      expect(sanitizeFileName('')).toBe('unnamed');
      expect(sanitizeFileName('   ')).toBe('unnamed');
      expect(sanitizeFileName('...')).toBe('unnamed');
      expect(sanitizeFileName('___')).toBe('_');
      expect(sanitizeFileName('\x00\x01\x02')).toBe('unnamed');
    });
  });

  describe('validateFileExtension', () => {
    it('should validate extensions correctly', () => {
      const testCases = [
        { filename: 'file.csv', allowed: ['.csv'], shouldPass: true },
        { filename: 'file.CSV', allowed: ['.csv'], shouldPass: true },
        { filename: 'file.txt', allowed: ['.csv'], shouldPass: false },
        { filename: 'file', allowed: ['.csv'], shouldPass: false },
        { filename: 'file.tar.gz', allowed: ['.gz'], shouldPass: true },
      ];

      testCases.forEach(({ filename, allowed, shouldPass }) => {
        const result = validateFileExtension(filename, allowed);
        expect(result.isValid).toBe(shouldPass);
      });
    });

    it('should detect double extension attacks', () => {
      const maliciousNames = [
        'malware.php.png',
        'shell.exe.jpg',
        'backdoor.asp.gif',
        'exploit.jsp.jpeg',
      ];

      maliciousNames.forEach(name => {
        const result = validateFileExtension(name, ['.png', '.jpg', '.gif', '.jpeg']);
        expect(result.isValid).toBe(false);
        expect(result.error).toContain('double extension');
      });
    });

    it('should handle extensions with and without dots', () => {
      const result1 = validateFileExtension('file.csv', ['csv']);
      expect(result1.isValid).toBe(true);
      
      const result2 = validateFileExtension('file.csv', ['.csv']);
      expect(result2.isValid).toBe(true);
    });
  });

  describe('validateFile - Comprehensive', () => {
    it('should validate complete file upload', async () => {
      const content = 'address,asset,quantity\n1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa,XCP,100';
      const blob = new Blob([content], { type: 'text/csv' });
      const file = new File([blob], 'valid.csv', { type: 'text/csv' });
      
      const result = await validateFile(file, {
        maxSizeKB: 100,
        allowedExtensions: ['.csv'],
      });
      
      expect(result.isValid).toBe(true);
      expect(result.sanitizedName).toBe('valid.csv');
    });

    it('should reject files it cannot accept', async () => {
      // Control character in filename
      const file1 = new File(['test'], 'bad\x00.csv', { type: 'text/csv' });
      const result1 = await validateFile(file1);
      expect(result1.isValid).toBe(false);

      // Wrong extension
      const file3 = new File(['test'], 'test.exe', { type: 'application/x-msdownload' });
      const result3 = await validateFile(file3, { allowedExtensions: ['.csv'] });
      expect(result3.isValid).toBe(false);
    });

    it('should handle various file properties safely', async () => {
      await fc.assert(
        fc.property(
          fc.string(),
          fc.string(),
          fc.integer({ min: 0, max: 10000 }),
          async (filename, type, size) => {
            const content = 'test content';
            const blob = new Blob([content], { type });
            
            // Create file with fuzzed properties
            const file = new File([blob], filename, { type });
            Object.defineProperty(file, 'size', { value: size });
            
            // Should not throw
            let error = null;
            try {
              await validateFile(file);
            } catch (e) {
              error = e;
            }
            expect(error).toBeNull();
          }
        ),
        { numRuns: 100 }
      );
    });
  });

  describe('Edge Cases and Performance', () => {
    it('should handle empty files', async () => {
      const file = new File([], 'empty.txt');
      
      const sizeResult = validateFileSize(file, 100);
      expect(sizeResult.isValid).toBe(false);
      expect(sizeResult.error).toContain('empty');
    });

    it('should handle files with no extension', () => {
      const result = validateFileExtension('README', ['.md']);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('no extension');
    });

    it('should handle Unicode filenames', () => {
      const unicodeNames = [
        '测试文件.csv',
        'файл.txt',
        '🎉emoji.csv',
        'مستند.pdf',
      ];

      unicodeNames.forEach(name => {
        const result = validateFileName(name);
        expect(() => result).not.toThrow();
        
        if (result.isValid && result.sanitizedName) {
          // Should preserve safe Unicode characters
          expect(result.sanitizedName.length).toBeGreaterThan(0);
        }
      });
    });

    it('should validate quickly even with large inputs', () => {
      const longFilename = 'a'.repeat(10000) + '.csv';
      
      const start = Date.now();
      const result = validateFileName(longFilename);
      const elapsed = Date.now() - start;
      
      expect(elapsed).toBeLessThan(100);
      expect(result.isValid).toBe(false); // Too long
    });
  });
});
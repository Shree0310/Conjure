import "server-only";

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

/**
 * Simple in-memory rate limiter for API endpoints.
 * Can be swapped with Redis/Upstash for production.
 */
class RateLimiter {
  private limits: Map<string, RateLimitEntry> = new Map();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number = 5, windowMinutes: number = 60) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMinutes * 60 * 1000;

    // Clean up expired entries every 5 minutes
    setInterval(() => this.cleanup(), 5 * 60 * 1000);
  }

  /**
   * Check if a request should be allowed
   *
   * @param key Identifier (e.g., IP address)
   * @returns Object with allowed status and retry info
   */
  check(key: string): {
    allowed: boolean;
    remaining: number;
    resetAt: Date;
    retryAfter?: number;
  } {
    const now = Date.now();
    const entry = this.limits.get(key);

    // No entry or expired entry - allow and create new
    if (!entry || entry.resetAt <= now) {
      const resetAt = now + this.windowMs;
      this.limits.set(key, {
        count: 1,
        resetAt,
      });

      return {
        allowed: true,
        remaining: this.maxRequests - 1,
        resetAt: new Date(resetAt),
      };
    }

    // Check if limit exceeded
    if (entry.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        resetAt: new Date(entry.resetAt),
        retryAfter: Math.ceil((entry.resetAt - now) / 1000),
      };
    }

    // Increment count and allow
    entry.count++;

    return {
      allowed: true,
      remaining: this.maxRequests - entry.count,
      resetAt: new Date(entry.resetAt),
    };
  }

  /**
   * Clean up expired entries to prevent memory leaks
   */
  private cleanup(): void {
    const now = Date.now();
    const keysToDelete: string[] = [];

    for (const [key, entry] of this.limits.entries()) {
      if (entry.resetAt <= now) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      this.limits.delete(key);
    }

    if (keysToDelete.length > 0) {
      console.log(`[RateLimit] Cleaned up ${keysToDelete.length} expired entries`);
    }
  }

  /**
   * Get current stats (for debugging)
   */
  getStats(): { totalKeys: number; config: { maxRequests: number; windowMs: number } } {
    return {
      totalKeys: this.limits.size,
      config: {
        maxRequests: this.maxRequests,
        windowMs: this.windowMs,
      },
    };
  }
}

// Export singleton instance
export const exportRateLimiter = new RateLimiter(5, 60); // 5 exports per hour

/**
 * Get the client identifier from the request (IP address)
 */
export function getClientId(request: Request): string {
  // Try to get real IP from headers (Vercel sets these)
  const forwarded = request.headers.get("x-forwarded-for");
  const realIp = request.headers.get("x-real-ip");

  const ip = forwarded?.split(",")[0].trim() || realIp || "unknown";

  return ip;
}

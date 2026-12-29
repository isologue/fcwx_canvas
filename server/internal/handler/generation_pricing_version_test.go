package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/isologue/fcwx/server/internal/service"
)

func TestPricingVersion84ReturnsPreconditionFailedAndIsNotForwarded(t *testing.T) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	abortJobError(c, service.ErrPricingChanged)
	if w.Code != http.StatusPreconditionFailed {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	h := http.Header{}
	h.Set("X-Canvas-Pricing-Version", "confirmed-version")
	h.Set("Content-Type", "application/json")
	filtered := filterJobHeaders(h)
	if filtered.Get("X-Canvas-Pricing-Version") != "" || filtered.Get("Content-Type") != "application/json" {
		t.Fatalf("计价版本泄露到上游/指纹: %+v", filtered)
	}
}

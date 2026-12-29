package handler

import (
	"github.com/gin-gonic/gin"
	"github.com/isologue/fcwx/server/internal/service"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReview87BillingConfirmationErrorAndHeader(t *testing.T) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	abortJobError(c, service.ErrBillingChanged)
	if w.Code != 412 {
		t.Fatal(w.Code)
	}
	header := http.Header{}
	header.Set("X-Canvas-Billing-Confirmation", `{"byok":true,"points":0}`)
	if filterJobHeaders(header).Get("X-Canvas-Billing-Confirmation") != "" {
		t.Fatal("付款确认不应存入上游头或指纹")
	}
}

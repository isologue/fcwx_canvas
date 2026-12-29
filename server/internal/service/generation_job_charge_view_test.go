package service

import (
	"testing"

	"github.com/isologue/fcwx/server/internal/model"
)

func TestGenerationJobViewReportsActualPlatformCharge(t *testing.T) {
	for _, tc := range []struct {
		name      string
		skip      bool
		binding   string
		requestID string
		charged   bool
	}{
		{"paid", false, "", "charge-1", true},
		{"free-model", true, "", "free-1", false},
		{"admin-channel", true, "", "admin-1", false},
		{"byok", true, "binding", "byok-1", false},
		{"no-consumption", false, "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := newSettlementDB(t)
			job := model.GenerationJob{ID: "job", UserID: "user", Status: model.JobStatusRunning, Kind: model.JobKindImage, ChargeSkipped: tc.skip, ChargeRequestID: tc.requestID, BYOKBindingID: tc.binding}
			if err := db.Create(&job).Error; err != nil {
				t.Fatal(err)
			}
			svc := &GenerationJobService{db: db}
			view, err := svc.Get("user", "job")
			if err != nil {
				t.Fatal(err)
			}
			if view.PlatformCharged != tc.charged {
				t.Fatalf("Get platformCharged=%v want %v", view.PlatformCharged, tc.charged)
			}
			list, err := svc.List("user", 10)
			if err != nil || len(list) != 1 || list[0].PlatformCharged != tc.charged {
				t.Fatalf("List lost charge flag: %+v err=%v", list, err)
			}
		})
	}
}

func TestCancelConfirmationQueryAndRepeatedCancelNeverDoubleCharge(t *testing.T) {
	db := newSettlementDB(t)
	svc, job := seedChargedJob(t, db, model.JobStatusQueued, false)
	for i := 0; i < 2; i++ {
		view, err := svc.Get(job.UserID, job.ID)
		if err != nil || !view.PlatformCharged {
			t.Fatalf("paid query: %+v err=%v", view, err)
		}
	}
	if readBalance(t, db, job.UserID) != 800 {
		t.Fatal("confirmation queries mutated balance")
	}
	for i := 0; i < 2; i++ {
		view, err := svc.Cancel(job.UserID, job.ID)
		if err != nil || view.Status != model.JobStatusCancelled {
			t.Fatalf("cancel: %+v err=%v", view, err)
		}
	}
	_, refunded, settled := jobStatusAndCredit(t, db, job.ID)
	if refunded || !settled || readBalance(t, db, job.UserID) != 800 || refundRows(t, db, job.UserID) != 0 {
		t.Fatal("manual cancellation must retain exactly the original consumption")
	}
	var count int64
	if err := db.Model(&model.CreditTransaction{}).Where("type = ?", model.CreditTypeConsume).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("consumption rows=%d err=%v", count, err)
	}
}
